# Proposal: Source locations from the MLscript compiler (hkmc2)

Yeung Miu Wan · 10 Dec 2026 · follows meeting 8 (26 Nov 2026)

**Goal.** In mlstudio, a user drags a bar in a chart and the number in the `.mls` file changes. Meeting 8 decided that the compiler itself should say where each value came from (file, line, column), with no separate parser.

**Finding.** hkmc2 already knows the exact location of every literal. Every token, syntax tree, term and IR value carries a `Loc`, and the location is dropped only at the very last step, when JavaScript is printed. The proposal is to print it there instead, in the format the supervisor wrote down:

```javascript
tmp = globalThis.Object.freeze(
  runtime.attachMetadata(["item", "units", "price"], "filepath.mls", 123, 12),
); // path, line, column
```

**Outline.**

1. How hkmc2 compiles a file, and where the location is lost
2. The solution in six parts (P1–P6) and what must change (S1–S7)
3. Five methods for locating the source of a value
4. Recommendation and plan

Each section ends with its open questions. Code references are to `hkust-taco/mlscript` (local `e43d852`, 9 Dec 2026); paths are under `hkmc2/shared/src/main/scala/hkmc2/` unless stated. The `// [S1]`–`// [S5]` and `// [E1]`–`// [E4]` comments in the local compiler repo mark the same places as this document.

---

## 1. How hkmc2 compiles a file

The full stage-by-stage walkthrough, with code for every stage, is in [MLscript Deep Dive, section 6](https://app.notion.com/p/wanyeung/MLscript-Deep-Dive-4325d246eb7780679551f950a66999df?source=copy_link). This section keeps only what the implementation depends on.

Suppose `demo.mls` holds one line, `val sales = [3, 5, 8]`, and we want to edit the **5**. The 5 is characters 16–17 of the file, so its location is `Loc(16, 17)`.

![If we want to edit 5: the location survives every stage until code generation](img/fig1-stages.svg)

Two objects carry the location, from the first stage to the last:

```scala
// Diagnostic.scala
final case class Loc(spanStart: Int, spanEnd: Int, origin: Origin)   // character offsets, end excluded
final case class Origin(fileName: io.Path, startLineNum: Int, fph: FastParseHelpers)

// utils/FastParseHelpers.scala: returns (1-based line, line text, 1-based column)
def getLineColAt(index: Int): (Int, String, Int)
```

What each stage means for the implementation:

| Stage | Key file | Why it matters here |
| --- | --- | --- |
| 1. Read & lex | `MLsCompiler.scala` (`ParserSetup`), `syntax/Lexer.scala` | Creates `Origin` and the line table; S2 (line/col), S3 (relative path) and S4 (file hash) read from here |
| 2. Parse | `syntax/Parser.scala` | Decides what is a literal (`IntLit`, `DecLit`, `StrLit`); `-3` is not one (S5) |
| 3. Semantic analysis | `semantics/Elaborator.scala`, `Config.scala` | `#config(...)` becomes a `SetConfig`; the new flag (S1) is read here |
| 4. IR generation | `codegen/Lowering.scala`, `codegen/Block.scala` | Every `Value.Lit`, `Tuple` and `Record` carries `toLoc`: the capture point |
| 5. Optimization | `codegen/CompilationPipeline.scala` | 18 passes; they must keep `toLoc`, but a literal folded away loses it |
| 6. Code generation | `codegen/js/JSBuilder.scala` | Prints `Object.freeze([ 3, 5, 8 ])` and drops `toLoc`: the step method E changes |

The two places the solution touches:

```scala
// codegen/Lowering.scala: the literal's location enters the IR
case st.Lit(lit) =>
  k(Value.Lit(lit)(trm.toLoc))

// codegen/Block.scala: "Rewrites preserve this span"
case class Tuple(mut: Bool, elems: Ls[Arg])(val toLoc: Opt[Loc]) extends Result

// codegen/js/JSBuilder.scala: the location is dropped here
case Value.Lit(lit) => literal(lit)            // just the text "5"; r.toLoc unused
case tuple @ Tuple(mut, es) =>
  val inner = bracketed("[", "]", insertBreak = true)(es.map(argument).mkDocument(doc", # "))
  if mut then inner else doc"$freeze(${inner})"   // globalThis.Object.freeze([...])
```

![Code generation prints only the text, and the Loc is dropped here](img/stage6-codegen.svg)

**Checking it.** DiffTests print each stage's output back into the `.mls` file. Adding this block to `hkmc2/shared/src/test/mlscript/HkScratch.mls` (with `sbt`, then `watch`) shows the IR with locations and the generated JS, which is how S6 will prove the flag changes nothing when off:

```text
:js
:loc
:lot
:sjs
val sales = [3, 5, 8]
```

### Open questions (section 1)

- Does `:loc` with `:lot` really print IR spans for `val sales = [3, 5, 8]`? It was not run here (sbt's Maven dependencies could not be downloaded).
- Do all 18 passes keep `toLoc` in practice? A DiffTest with `chart(sales)` after `BlockSimplifier` inlining would show it.
- Is the Wasm backend in scope, or JavaScript only for now?

---

## 2. The solution in six parts (P1–P6)

Bidirectional editing splits into six parts. The figure places each part, and each must-change item (S1–S7), on the compiler stage where it happens.

![The same stages, with P1–P6 and S1–S7 placed where they happen](img/fig2-parts.svg)

| Part               | Decision                                            | This proposal                                                                                                | Must change |
| ------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------- |
| P1 Scope           | Which values the chart may edit                     | Number and string literals in arrays or records; `-3` counts as a literal; computed values are not draggable | S5          |
| P2 Flag            | How to switch it on without changing today's output | `#config(trackSourceLocs: true)`, off by default                                                             | S1, S6      |
| P3 Capture from IR | Which properties to keep                            | File (relative path), line and column, offsets, and a hash of the file                                       | S2, S3, S4  |
| P4 Carry           | How the location travels into the running program   | Attached to the array before `Object.freeze` (method E, section 3)                                           | E1–E4       |
| P5 Output          | What the host receives                              | `runtime.sourceLocOf(sales)`                                                                                 | E4          |
| P6 Edit back       | How a drag becomes a source edit                    | Check the hash, replace `text[start, end)`, save, recompile                                                  | S7          |

P1, P4 and P6 are the easy ones to miss. P1 decides which chart elements are draggable at all. P4 decides whether a value still has a location after `filter` or an import. Without P6's staleness check, an edit made before the drag shifts the offsets, and the drag rewrites the wrong characters.

All must-change items:

| No. | Must change                                            | Where                                                              | Why                                                                             |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| S1  | Flag `trackSourceLocs` (P2)                            | `Config.scala`: field, `Config.default`, `parseField`              | Default output must stay byte-identical, or hundreds of DiffTest outputs change |
| S2  | Turn a `Loc` into `{file, start, end, line, col}` (P3) | Helper using `origin.fph.getLineColAt` and `origin.startLineNum`   | `Loc` holds offsets only; offsets are for editing, line and column for display  |
| S3  | Relative file path (P3)                                | Helper using `Origin.fileName` and `config.baseDir`                | Absolute paths differ per machine and would end up in output and tests          |
| S4  | Source hash (P3, P6)                                   | `ParserSetup` in `MLsCompiler.scala`, right after the file is read | The host uses it to tell whether the locations are stale                        |
| S5  | Negative literals (P1)                                 | `codegen/Lowering.scala`, where unary operators are lowered        | `-3` is `-` applied to `3`; record the span of the whole `-3`                   |
| S6  | A DiffTest file (P2)                                   | New `hkmc2/shared/src/test/mlscript/codegen/SourceLocs.mls`        | Shows the generated JS and proves the output is unchanged with the flag off     |
| S7  | Host edit and staleness check (P6)                     | mlstudio, not the compiler                                         | Edit only if the hash matches; otherwise recompile first                        |

### P1 Scope: which values can be edited

A value is draggable if it is written as a literal in the source: `IntLit`, `DecLit` or `StrLit` inside an array or a record. Its location is then one range of text, and an edit replaces exactly that range.

Two cases need care:

- **Negative numbers (S5).** `-3` is not a literal: it is the unary `-` applied to `3`, so it reaches `Lowering` as a call. When the operand is a literal, record the span of the whole `-3`, so that writing back `-4` or `2` replaces the sign too.
- **Computed values.** `x * 2` or `sum(sales)` have no single literal behind them. In phase 1 they are shown as not draggable. Section 3 (C+) describes how they could become draggable later.

### P2 Flag: `#config(trackSourceLocs: true)`

`#config(...)` is MLscript's existing per-file compiler setting: written in a `.mls` file, it affects only that file. The repo's tests already use it:

```text
#config(commentGeneratedCode: true)      // comment the generated JS
#config(target: Wasm)                    // use the Wasm backend
#config(deadBranchRemoval: true)         // turn on one optimization
#config(liftDefns: None, inlining: None) // turn off two optimizations
```

`trackSourceLocs` is the new field this proposal adds (S1). The existing machinery does the rest:

1. `#config(...)` is parsed into a syntax tree like any other code.
2. `Elaborator` turns it into a `SetConfig` statement.
3. `CompilerCtx` calls `Config.extractConfigFromStats`, which applies every `SetConfig` in the file, in order, to the `Config`; lowering, optimization and `JSBuilder` all read that `Config`.
4. `Config.parseField` maps each name to a field.

```scala
// Config.scala (existing code)
def extractConfigFromStats(prgm: semantics.Term.Blk)(using Config) =
  val configModify = prgm.stats.collect:
    case sc: semantics.SetConfig => sc.modify
  .foldLeft(identity[Config]): (acc, modify) =>
    cfg => modify(acc(cfg))
  configModify(config)

// an existing boolean field in parseField
case "commentGeneratedCode" =>
  parsedField(value)(parseBool)(v => _.copy(commentGeneratedCode = v))

// [S1] to add, following the same pattern
case "trackSourceLocs" =>
  parsedField(value)(parseBool)(v => _.copy(trackSourceLocs = v))
```

`commentGeneratedCode` is the closest model: also a boolean, off by default, affecting only code generation.

|               | `demo.mls`                                       | Generated `demo.mjs`                                                                        |
| ------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Off (default) | `val sales = [3, 5, 8]`                          | `sales = globalThis.Object.freeze([ 3, 5, 8 ]);`, identical to today                        |
| On            | `#config(trackSourceLocs: true)` + the same line | `sales = globalThis.Object.freeze(runtime.attachMetadata([ 3, 5, 8 ], "demo.mls", 1, 13));` |

Who turns it on: either the user writes the line at the top of the file, or mlstudio sets `trackSourceLocs = true` through the compiler API when it compiles for preview. The host must not insert the `#config` line in front of the text it compiles: every offset after it would shift by that line's length. S6, a new DiffTest, proves that the output is unchanged with the flag off.

### P3 Capture from IR: which properties to keep

| Property       | From                                                 | Used for                                               |
| -------------- | ---------------------------------------------------- | ------------------------------------------------------ |
| `path`         | `Origin.fileName`, relative to `config.baseDir` (S3) | Which file to edit; stable across machines             |
| `line`, `col`  | `origin.fph.getLineColAt(spanStart)` (S2)            | The supervisor's format; display and VS Code positions |
| `start`, `end` | `Loc.spanStart`, `Loc.spanEnd`                       | The exact range to replace                             |
| `hash`         | the file text, in `ParserSetup` (S4)                 | Detecting stale locations before an edit               |

The array's own location is not enough to edit one element: knowing that `[` is at line 1, column 13 does not say where the 5 is. Each element's position has to be captured as well (see the open questions).

Scala and JavaScript string indices both count UTF-16 code units, so offsets go straight into VS Code's `document.positionAt(offset)`. `getLineColAt` is 1-based and VS Code is 0-based, so the host subtracts 1.

### P4 Carry: into the running program

This is where the five methods in section 3 differ. The recommended method, E, attaches the location to the array itself, just before it is frozen:

```javascript
sales = globalThis.Object.freeze(
  runtime.attachMetadata([3, 5, 8], "demo.mls", 1, 13),
);
```

Because the metadata is attached before `Object.freeze`, it can be a non-enumerable property of the array: no `WeakMap` is needed, and printing, JSON and equality ignore it. The repo's latest commit, `e43d852` (skip every non-enumerable property when rendering an object), means it does not show up in `print(sales)` either.

### P5 Output: what the host receives

```mlscript
// [E4] Runtime.mls (pseudocode)
val sourceLocKey = Symbol("mls.sourceLoc")
fun attachMetadata(arr, path, line, col, ...elemLocs) =
  Object.defineProperty(arr, sourceLocKey, value: {path, line, col, elemLocs}, enumerable: false)
  arr
fun sourceLocOf(x) = x.[sourceLocKey]   // undefined when untracked
```

The chart calls `sourceLocOf(sales)` and gets `{path: "demo.mls", line: 1, col: 13, elemLocs: …}`. Only elements with a location are drawn as draggable. The chart must keep a reference to the array itself, not just the numbers it read out of it. VS Code converts line and column with `document.offsetAt({line: line - 1, character: col - 1})`.

### P6 Edit back: after a drag

1. The chart reports "element 1 of `sales` is now 6".
2. The host looks up that element's range and compares the stored hash with the file on disk (S7).
3. If they match, it replaces `text[16, 17)` with `6` and saves; the existing Ctrl+S loop recompiles and the chart redraws. If they differ, it recompiles first and asks the user to drag again.

### Open questions (section 2)

- `attachMetadata` carries only the array's path, line and column. Editing one element needs that element's position. Could it take one more argument, e.g. `attachMetadata(arr, path, line, col, [[line, col, length], …])`? The alternative, rescanning the text from the array's start, amounts to writing another parser.
- Is `#config(trackSourceLocs: true)` the right switch, or should the host turn it on through the compiler API?
- Which directory should paths be relative to: `config.baseDir`, or the mlstudio workspace root?
- Should string literals be draggable (e.g. renaming a category label), or numbers only?

---

## 3. The five methods compared

All methods share P1, P2 and P6. They differ in where they capture the location (P3), how they carry it (P4), and what the host gets (P5).

| Method | Captured at                    | Carried as                                    | Host gets                     | After an import | After `filter` / `map`                 | Changes program meaning | Compiled JS for `val sales = [3, 5, 8]`                                       | Verdict                       |
| ------ | ------------------------------ | --------------------------------------------- | ----------------------------- | --------------- | -------------------------------------- | ----------------------- | ----------------------------------------------------------------------------- | ----------------------------- |
| A      | Semantic analysis              | Side file `.locs.json`                        | `locs["sales[1]"]`            | lost            | lost                                   | no                      | `Object.freeze([3, 5, 8])` unchanged, plus `demo.locs.json`                   | **Not acceptable**            |
| B      | IR, before optimization        | `WeakMap`: array → location table             | `locOf(sales)`                | kept            | lost                                   | no                      | `SourceLocs.register(Object.freeze([3, 5, 8]), [{start: 13, …}, …])`          | Workable                      |
| C      | IR, before optimization        | Each number replaced by a wrapper object      | `x.loc` on the number         | kept            | **kept**                               | **yes**                 | `Object.freeze([Located.mk(3, {…}), Located.mk(5, {…}), Located.mk(8, {…})])` | Workable, high risk (phase 2) |
| C+     | IR; operators instrumented too | Wrappers + provenance tree                    | `x.prov`, solvable backwards  | kept            | **kept; arithmetic results draggable** | **yes**                 | As C, and `x * 2` becomes `Tracked.mul(x, 2)`                                 | Phase 3                       |
| D      | Code generation                | `.mjs.map` file                               | JS line/col → source line/col | n/a             | n/a                                    | no                      | `Object.freeze([3, 5, 8])` plus `//# sourceMappingURL=demo.mjs.map`           | **Not acceptable**            |
| E      | Code generation                | Property on the array, attached before freeze | `sourceLocOf(sales)`          | kept            | lost                                   | no                      | `Object.freeze(runtime.attachMetadata([3, 5, 8], "demo.mls", 1, 13))`         | **Most aligned** (phase 1)    |

The reason for rejecting A (`chart(filter(sales, ...))` loses its link) partly applies to B and E too: they fix imported values, but `filter` returns a new array with no locations. Only C and C+ keep locations through `filter` and `map`, at the cost of changing how the program behaves.

### A. Front-end location index (semantic analysis): not acceptable

Locations are stored only in a "static name → span" side file, so the host must know which name it is charting. `chart(sales)` works, but `chart(filter(sales, ...))` or a value imported from another module loses its link.

- Capture: walk the Term tree after semantic analysis and record each literal's path, e.g. `"sales[1]" → Loc(16, 17)`.
- Carry: not through the running program; a `<name>.locs.json` beside the `.mjs`.
- Output: the host reads `locs.json` and looks up by name.

| Where                                                     | Change                                                      |
| --------------------------------------------------------- | ----------------------------------------------------------- |
| `semantics/Elaborator.scala` (`case lit: Literal =>`)     | Read spans from the `Term.Lit`s made here                   |
| `CompilerCtx.scala` (after `val artifactConfig = …`)      | With the flag on, build the index from the elaborated block |
| `MLsCompiler.scala` (next to `cctx.fs.write(out, jsStr)`) | Write `<name>.locs.json` beside `<name>.mjs`                |

### B. IR pass + WeakMap (before optimization)

A `BlockTransformer` pass, modelled on `ReflectionInstrumenter`, rewrites each tuple or record of literals into a runtime call that registers the object with its location table. The runtime keeps the table in a `WeakMap`, so the array stays frozen and nothing leaks.

```scala
// codegen/SourceLocInstrumenter.scala (pseudocode)
class SourceLocInstrumenter(using Config, State, Raise, Ctx)
    extends BlockTransformer(new SymbolSubst()):
  override def applyResult(r: Result)(k: Result => Block): Block = r match
    case t: (Tuple | Record) if hasLiteralElem(t) =>
      super.applyResult(t): t2 =>
        // [3, 5, 8]  ==>  Runtime.SourceLocs.register(Object.freeze([3, 5, 8]), locTable)
        val tmp = freshTemp()
        Assign(tmp, t2,
          k(Call(runtimePath("SourceLocs", "register"),
                 List(List(tmp.asArg, locTableOf(t).asArg)))(t.toLoc)))
    case _ => super.applyResult(r)(k)

// CompilationPipeline.run, before ReflectionInstrumenter
runPass("SourceLocInstrumenter"): prog =>
  if config.trackSourceLocs then SourceLocInstrumenter().applyProgram(prog) else prog
```

```mlscript
// Runtime.mls (pseudocode)
module SourceLocs with
  val table = new WeakMap()
  fun register(obj, locs) = table.set(obj, locs); obj
  fun locOf(obj) = table.get(obj)      // undefined when untracked
```

Good: works on the IR, so a future Wasm backend can reuse it; numbers stay plain numbers. Weak: arrays made by `map` or `filter` are untagged. B can also emit the same `attachMetadata` call as E; then the host side is identical, and only the step that produces it differs.

### C. Wrapper objects for numbers (before optimization)

Replace each tracked literal with an object that carries its own location, `Located(5, loc)`. The object implements `valueOf()`, so `+ - * / < >` still get 5.

This is the only method under which `chart(filter(sales, x => x > 4))` stays draggable: `filter` returns `[Located(5), Located(8)]`, and both still carry their locations.

```mlscript
// Runtime.mls (pseudocode)
class Located(val value, val loc) with
  fun valueOf() = value          // JS calls this for + - * / < >
  fun toString() = String(value)
module Located with
  fun mk(v, loc) = new Located(v, loc)
  fun unwrap(x) = if x is Located then x.value else x
```

The cost: once the flag is on, the program can behave differently.

| Code                                   | Plain 5    | Wrapped 5                                  |
| -------------------------------------- | ---------- | ------------------------------------------ |
| `x + 1`, `x < 8`, `Math.max(...sales)` | 6, true, 8 | same (via `valueOf`)                       |
| `x === 5`                              | true       | **false**                                  |
| `if x is 5 then …`                     | matches    | **does not match** (compiles to `x === 5`) |
| `typeof x`                             | `"number"` | **`"object"`**                             |
| `JSON.stringify(sales)`                | `[3,5,8]`  | **three objects**                          |

| Where                                                           | Change                                                                             |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `codegen/BlockTransformer.scala` (`applyResult`)                | A new pass wraps each `Value.Lit` in a tuple or record in `Located.mk(value, loc)` |
| `test/mlscript-compile/Runtime.mls`                             | New `Located` class                                                                |
| `test/mlscript-compile/Rendering.mls`                           | Render a `Located` as a plain number                                               |
| `codegen/js/JSBuilder.scala` (`case Case.Lit(lit) =>`, `"==="`) | Unwrap before pattern matching and equality                                        |

If adopted, enable it only for Studio's preview runs, never for exported code.

### C+. Tracked values with a provenance tree (extension of C)

C+ also records how each number was computed: with the flag on, `+ - * /` build a provenance tree as they compute. On a drag, the system solves backwards along that tree and rewrites only the source literal at its root.

```typescript
type Span = { start: number; end: number };
type Prov =
  | { kind: "Literal"; span: Span } // a literal in the source; can be rewritten
  | { kind: "Const" } // no span; cannot be changed
  | { kind: "Unary"; op: string; arg: TrackedVal } // e.g. -x
  | { kind: "BinOp"; op: string; left: TrackedVal; right: TrackedVal } // e.g. x * 2
  | { kind: "External"; sourceId: string }; // e.g. a cell of a CSV file
type TrackedVal = { value: number; prov: Prov };
```

Example (the 8 is at `Span(19, 20)`, the 2 in `x * 2` at `Span(86, 87)`):

```text
val sales = [3, 5, 8]
val big = filter(sales, x => x > 4)
val res = map(big, x => x * 2)
```

1. `filter` passes 5 and 8 through untouched, locations included.
2. The instrumented `*` gives `TrackedVal(16, BinOp("*", 8 @ Span(19, 20), 2 @ Span(86, 87)))`.
3. The user drags 16 to 20. Holding the formula constant 2 fixed gives `20 ÷ 2 = 10`, which reaches the literal at `Span(19, 20)`.
4. Replace `text[19, 20)` with `10` and recompile: `res = [10, 20]`, exactly what was dragged (PutGet holds).

![Dragging 16 to 20: solve backwards, then rewrite only the source 8](img/cplus-backward.svg)

| Operation                            | Solve for `a` (target `v`, other side fixed at `c`) |
| ------------------------------------ | --------------------------------------------------- |
| `a + c`                              | `a = v − c`                                         |
| `a − c` / `c − a`                    | `a = v + c` / `a = c − v`                           |
| `a × c`                              | `a = v ÷ c` (c ≠ 0)                                 |
| `a ÷ c`                              | `a = v × c`                                         |
| `−a`                                 | `a = −v`                                            |
| `x * 0`, `round`, `max`, comparisons | not invertible, not draggable                       |

Update policy: change data rather than formulas (constants inside lambdas are fixed); let users freeze literals, as in Sketch-n-Sketch; ask when still ambiguous; warn when one literal is used in several places.

Three classic problems: **control flow** (in `if x > 4 then 10 else 20`, the 10 was chosen because of x; mark it not draggable), **aggregation** (dragging `sum(sales)` has no single answer; not draggable in the first version), and **performance** (an object and a tree per number; mitigate with instrumentation only in preview, or lazy provenance: re-run with tracking only when the user grabs an element).

| Where                                                | Change                                                                           |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| `codegen/Lowering.scala` (built-in binary operators) | With the flag on, lower `a * b` to `runtime.Tracked.mul(a, b)`, likewise `+ - /` |
| `test/mlscript-compile/Runtime.mls`                  | `TrackedVal` and `add`, `mul`, …, building `BinOp` nodes                         |
| mlstudio (host)                                      | Backward solver and update policy, then P6 writes back                           |

### D. Source map (code generation): not acceptable as a drag solution

While `JSBuilder` prints each `Result` with a `toLoc`, record "JS line/col → MLscript line/col" and write a standard Source Map v3 file. The running program never sees `.mjs.map`, so a chart holding `sales` cannot learn where 5 is. D is kept only as a possible later debugging feature (breakpoints in `.mls` files, mapped error stacks).

| Where                                        | Change                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| `codegen/js/JSBuilder.scala`                 | Record a mapping whenever a `Result` is printed                                |
| `utils/document/Document.scala` (`mkString`) | Report the output line/col of each piece of text; the largest part of the work |
| `MLsCompiler.scala`                          | Write `<name>.mjs.map` and append `//# sourceMappingURL=`                      |

### E. Attach metadata at freeze (code generation): most aligned with the original ask

When the compiler prints an immutable array or record, it wraps it in `runtime.attachMetadata(…)` before freezing it. This is the original ask: no separate parser, and the compiler's own output carries locations. It is exactly the supervisor's format.

```scala
// [E1] codegen/js/JSBuilder.scala (pseudocode)
case tuple @ Tuple(mut, es) =>
  val inner = ...                                   // unchanged
  val tagged = tuple.toLoc match
    case S(l) if config.trackSourceLocs =>          // S1
      val (line, _, col) = l.origin.fph.getLineColAt(l.spanStart)        // S2
      doc"$runtimeVar.attachMetadata(${inner}, ${relPath(l)}, ${line}, ${col}${elemLocsDoc(es)})"  // [E3]
    case _ => inner
  if mut then tagged else doc"$freeze(${tagged})"   // attach BEFORE freeze
```

| Marker | Where                                                           | Change                                                                                       |
| ------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| E1     | `codegen/js/JSBuilder.scala` (`case tuple @ Tuple(mut, es) =>`) | With the flag on and a `toLoc`, wrap the array in `runtime.attachMetadata(…)`, then `freeze` |
| E2     | `codegen/js/JSBuilder.scala` (`case Record(mut, flds) =>`)      | Same for records                                                                             |
| E3     | New helpers in `JSBuilder.scala`                                | Print path, line and column (S2, S3), and element positions if adopted                       |
| E4     | `test/mlscript-compile/Runtime.mls`                             | Add `attachMetadata` and `sourceLocOf` (see P5)                                              |

Generated JS (line 1, `[` at column 13):

```javascript
sales = globalThis.Object.freeze(
  runtime.attachMetadata([3, 5, 8], "demo.mls", 1, 13),
);
// with element positions: …, "demo.mls", 1, 13, [[1, 14, 1], [1, 17, 1], [1, 20, 1]]));
```

Good: the most direct way to meet "the compiler produces locations we can use directly"; the smallest change (no new pass); runs after optimization, so only arrays that are really printed get tagged. Weak: puts semantics into the printer; JS only; like B, arrays made by `filter` and `map` have no locations; a literal already folded away has none.

### Why not the optimizer or the lexer

- **Optimization passes** inline, propagate constants and remove tuples. B and C must run before them; E runs after them and relies on the rule that rewrites preserve `toLoc`.
- **The lexer** already attaches a span to every token. It would only need changing to keep comments and whitespace for lossless printing, which we do not need: an edit replaces one range of the original text and leaves the rest as it was.

### Open questions (section 3)

- Should `attachMetadata` be printed by `JSBuilder` (E) or produced by an IR pass (B)?
- When a drag would break PutGet (a value leaving a `filter`), should the chart limit the drag range or ask the user?
- Phases 2 and 3 wrap numbers in objects. How should types and `checkCasts` treat them, given they expect `Int`?

---

## 4. Recommendation and plan

Three phases, each of which can be demoed on its own:

| Phase | Method                                       | Draggable values                                     | Provenance                         | Main work                                              |
| ----- | -------------------------------------------- | ---------------------------------------------------- | ---------------------------------- | ------------------------------------------------------ |
| 1     | E (the supervisor's `attachMetadata` format) | Literals in arrays and records                       | Literal only                       | S1–S7, E1–E4                                           |
| 2     | C                                            | Literals after `filter`, `map`, sorting and indexing | Literal, travelling with the value | Wrapper class, rendering, equality, typing             |
| 3     | C+                                           | Results of `+ - * /`                                 | Literal, Unary, BinOp              | Instrumented operators, backward solver, update policy |

Phase 1 steps:

1. S1 flag and S6 DiffTest: prove the output is unchanged with the flag off.
2. E1, E3, E4: emit `attachMetadata(array, path, line, col)` for literal arrays; check `:sjs` for `[3, 5, 8]` and `[-1, 2]` (S5).
3. Settle the element-position format (section 2 open questions) and add it to `attachMetadata`.
4. Rebuild the compiler bundle into mlstudio's `runtime/`; the chart reads `sourceLocOf`, only bars with a location are draggable; S7 writes back.
5. E2: extend to records. Then evaluate phases 2 and 3 for performance (lazy provenance) and typing.

Phase 1 should cover the charts with literal data in `demo.mls` and `chart.mls` (to confirm against the fixtures). If putting this in the printer is not accepted, phase 1 can use B with the same output and no change on the host side.

### Open questions (section 4)

- Should the compiler change live on a branch of `hkust-taco/mlscript` aimed at a PR, or only in mlstudio's bundled compiler?
- Is phase 1 (literals only, no `filter` / `map`) enough for the next demo, or is phase 2 expected too?

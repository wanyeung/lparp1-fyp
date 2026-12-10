# Proposal: Source locations from the MLscript compiler (hkmc2)

Yeung Miu Wan · 10 Dec 2026 · follows meeting 8 (26 Nov 2026)

**Goal.** In mlstudio, a user drags a bar in a chart and the number in the `.mls` file changes. Meeting 8 decided that the compiler itself should say where each value came from (file, line, column), with no separate parser.

**Finding.** hkmc2 already knows the exact location of every literal. Every token, syntax tree, term and IR value carries a `Loc`, and the location is dropped only at the very last step, when JavaScript is printed. The proposal is to print it there instead, in the format the supervisor wrote down:

```javascript
tmp = globalThis.Object.freeze(runtime.attachMetadata([
  "item",
  "units",
  "price"
], "filepath.mls", 123, 12)); // path, line, column
```

**Outline.**

1. How hkmc2 compiles a file, and where the location is lost
2. The solution in six parts (P1–P6) and what must change (S1–S7)
3. Five methods for locating the source of a value
4. Recommendation and plan

Each section ends with its open questions. Code references are to `hkust-taco/mlscript` (local `e43d852`, 9 Dec 2026); paths are under `hkmc2/shared/src/main/scala/hkmc2/` unless stated. The `// [S1]`–`// [S5]` and `// [E1]`–`// [E4]` comments in the local compiler repo mark the same places as this document.

---

## 1. How hkmc2 compiles a file

The whole pipeline for one file runs in `CompilerCtx.getElaboratedBlock` (parse → elaborate → lower → optimize), and `MLsCompiler.compileModule` then prints JS. Suppose `demo.mls` holds one line, `val sales = [3, 5, 8]`, and we want to edit the **5**. The 5 is characters 16–17 of the file, so its location is `Loc(16, 17)`.

![If we want to edit 5: the location survives every stage until code generation](img/fig1-stages.svg)

Two objects carry the location:

- `Loc(spanStart, spanEnd, origin)`: character offsets of a piece of source, end excluded.
- `Origin(fileName, startLineNum, fph)`: which file, and the line table (`FastParseHelpers`) that turns an offset into line and column.

```scala
// Diagnostic.scala
final case class Loc(spanStart: Int, spanEnd: Int, origin: Origin)
final case class Origin(fileName: io.Path, startLineNum: Int, fph: FastParseHelpers)

// utils/FastParseHelpers.scala: returns (1-based line, line text, 1-based column)
def getLineColAt(index: Int): (Int, String, Int)
```

### 1.1 Read and lex the file

**Preprocessing.** There is no C-style preprocessor. `ParserSetup` reads the file, builds a line-start table, and creates the `Origin` that every later `Loc` points to. Directives such as `#lang` and `#config(...)` are parsed as ordinary trees and read later by `Config`.

```scala
// MLsCompiler.scala
val block  = CompilerCtx.get.fs.read(file)
val fph    = new FastParseHelpers(block)   // line-start table
val origin = Origin(file, 0, fph)
val lexer  = new syntax.Lexer(origin, dbg = false)
val tokens = lexer.bracketedTokens
val parser = new syntax.Parser(origin, tokens, rules, raise, dbg = false)
val result = parser.parseAll(parser.block(allowNewlines = true))
```

![Preprocessing builds the Origin that every later Loc shares](img/stage0-preprocessing.svg)

**Lexing.** `Lexer.lex` is a tail-recursive scanner. Every token is paired with the span it was read from; `bracketedTokens` then nests tokens inside brackets and indentation blocks.

```scala
// syntax/Lexer.scala
def loc(start: Int, end: Int): Loc = Loc(start, end, origin)
inline def go(j: Int, tok: Token) = lex(j, ind, (tok, loc(i, j)) :: acc)
lazy val bracketedTokens: Ls[Stroken -> Loc] = ...
```

For our line: `val` (0–3), `sales` (4–9), `=` (10–11), `3` (13–14), `5` (16–17), `8` (19–20). Ranges are half-open, so if the 5 is dragged to 6, the host replaces exactly character 16.

![Lexing: every token remembers its character range](img/stage1-lexing.svg)

### 1.2 Parse

`Parser` is a hand-written precedence parser driven by `ParseRule` tables. It builds `syntax.Tree`, an `enum` that extends `AutoLocated`: a node gets an explicit span from its tokens, or the union of its children's spans.

```scala
// syntax/Tree.scala
enum Tree extends AutoLocated:
  case Ident(name: Str)
  case IntLit(value: BigInt)      extends Tree with Literal
  case DecLit(value: BigDecimal)  extends Tree with Literal
  case StrLit(value: Str)         extends Tree with Literal
  ...

// syntax.scala
trait AutoLocated extends Located:
  def withLoc(loco: Opt[Loc]): this.type  // set once
  def toLoc: Opt[Loc] = mkLoc(children)   // else derived from children
```

The line becomes a `TermDef` (kind `ImmutVal`) whose `head` is `Ident sales` and whose `rhs` is a `Tup` of three `IntLit`s. `:pt` prints this tree; for `val x = 1` (`basics/Indentation.mls`):

```text
TermDef:
  k = ImmutVal
  head = Ident of "x"
  rhs = S of IntLit of 1
```

![Parsing: tokens form a syntax tree, and every node keeps a Loc](img/stage2-parsing.svg)

### 1.3 Semantic analysis

`Elaborator` (about 4,400 lines) resolves names to symbols, desugars, and turns `Tree` into `semantics.Term`. `Term` is also `AutoLocated`, so `Term.Lit(IntLit 5)` keeps the literal's span without extra code. The compiler already turns spans into values here: `source.line` and `source.file` are compile-time intrinsics (`test/mlscript/newres/SourceLocations.mls`).

```scala
// semantics/Elaborator.scala
case lit: Literal => Term.Lit(lit)
...
if sym.contains(ctx.builtins.source.line) then
  val loc = tree.toLoc.getOrElse(???)
  val (line, _, _) = loc.origin.fph.getLineColAt(loc.spanStart)
  Term.Lit(IntLit(loc.origin.startLineNum + line))
```

`sales` gets a unique symbol, printed `sales⁰` in test output (the superscript tells apart variables with the same name).

![Semantic analysis: names become symbols; the Loc is carried over unchanged](img/stage3-semantic.svg)

### 1.4 IR generation

`Lowering` turns `Term` into the Block IR in continuation-passing style (`k` is "what to do with the result"). Every IR `Result` (literal, tuple, record, call) takes its source span as a second argument list. This is where the location is most useful: one level above JavaScript, but still tied to the source.

```scala
// codegen/Lowering.scala
case st.Lit(lit) =>
  k(Value.Lit(lit)(trm.toLoc))

// codegen/Block.scala
/** The source expression that produced an IR result is independent of its operands.
  * Rewrites preserve this span; generated results with no source expression use `N`. */
sealed abstract class Result extends Located:
  val toLoc: Opt[Loc]
case class Tuple(mut: Bool, elems: Ls[Arg])(val toLoc: Opt[Loc]) extends Result
case class Record(mut: Bool, elems: Ls[RcdArg])(val toLoc: Opt[Loc]) extends Result
```

![IR generation: every Value.Lit carries its own Loc](img/stage4-ir.svg)

**What the IR looks like.** The IR is a tree of Scala case classes, and the test tool prints it two ways. Real output from `newres/NestedClasses.mls` for `let x = new Foo.Bar`:

`:lot` (Lowered IR Tree) prints one node and its fields per line:

```text
Program:
  main = Assign:
    lhs = x⁰
    rhs = Instantiate:
      mut = false
      cls = Select{sym=class:Bar¹}:
        qual = MemberRef{disamb=module:Foo²}:
          bms = member:Foo⁰
          disamb = module:Foo²
        name = Ident of "Bar"
      argss = Ls of
        Nil
```

![Each line of :lot is one node; indentation is the parent–child link](img/ir-lot-tree.svg)

`:sir` prints the same tree as one line of code: `set x⁰ = new Foo².Bar¹(); end`. Another real example (`basics/MultiParamListClasses.mls`): `Foo(1, 2)(3)(4)` prints as `let baseCall; set baseCall = new Foo⁰(1, 2, 3); return baseCall(4)`.

**Seeing the location with `:loc`.** `:loc` appends `loc[line:col-line:col]` to every node that has a span. Real output (`meta/LocDebugging.mls`, program `111 + 222`):

```text
// :pt  Parsed tree
OpApp loc[1:1-1:10]:
  lhs = IntLit loc[1:1-1:4] of 111
  op = Ident loc[1:5-1:6] of "+"
  rhss = Ls of
    IntLit loc[1:7-1:10] of 222
// :rt  Resolved tree
Blk loc[1:1-1:10]:
  res = App loc[1:1-1:10]:
    lhs = SimpleRef loc[1:5-1:6] of builtin:+⁰
    rhs = Tup loc[1:1-1:10] of Ls of
      Fld loc[1:1-1:4]:
        term = Lit loc[1:1-1:4] of IntLit loc[1:1-1:4] of 111
      Fld loc[1:7-1:10]:
        term = Lit loc[1:7-1:10] of IntLit loc[1:7-1:10] of 222
```

IR `Result`s are `Located` too, so `:loc` with `:lot` should print IR spans. For `val sales = [3, 5, 8]` it would be roughly (not run; see open questions):

```text
rhs = Tuple loc[1:13-1:22]:
  mut = false
  elems = Ls of
    Arg: value = Lit loc[1:14-1:15] of IntLit 3
    Arg: value = Lit loc[1:17-1:18] of IntLit 5
    Arg: value = Lit loc[1:20-1:21] of IntLit 8
```

`loc[1:17-1:18]` is `Loc(16, 17)`: offsets count from 0, columns from 1.

### 1.5 Optimization

`CompilationPipeline.run` applies 18 passes in a fixed order: 12 mandatory lowering passes, then the real optimizations.

```scala
// codegen/CompilationPipeline.scala (abridged)
runPass("LambdaRewriter")(...)
runPass("Lifter")(...); runPass("Deforest")(...)
runPass("HandlerLowering")(...); runPass("AsyncLowering")(...)
runPass("Flattening")(...); ... runPass("ClassParamFlattener")(...)
runPass("ReflectionInstrumenter")(ReflectionInstrumenter(using summon).apply)
preOptimizeHook(result)
runPass("TailRecOpt")(...)
runPass("FlowAnalysisBasedRewrite")(...)
runPass("WorkerWrapper")(...)
runPass("BlockSimplifier 1")(simplifier.apply)   // inlining, constant propagation, dead code
runPass("TailRecOpt")(...)
runPass("BlockSimplifier 2")(simplifier.apply)
```

![Optimization: the IR goes through 18 passes; each should preserve toLoc](img/stage5-optimization.svg)

**What lowering means.** Lowering turns high-level features (lambdas, nested classes, effect handlers, async, multi-parameter-list constructors) into simpler constructs closer to JavaScript, so the code generator only has to understand a few basic ones. `Lowering.scala` (Term → IR) is the first and largest lowering; these 12 passes lower the IR further:

| # | Pass | What it does | When it has an effect |
| --- | --- | --- | --- |
| 1 | `LambdaRewriter` | Turns each anonymous lambda into a named private function | When the program has lambdas |
| 2 | `Lifter` | Lifts nested functions and classes to the top level | On by default (`liftDefns`) |
| 3 | `Deforest` | Fuses "build a value, then take it apart" | Only with `#config(deforest: …)` |
| 4 | `HandlerLowering` | Compiles effect handlers into explicit continuation code | With `effectHandlers` |
| 5 | `AsyncLowering` | Rewrites async functions into a wrapper plus a state machine | When there are async functions |
| 6 | `Flattening` | Flattens nested blocks into one sequence | Always |
| 7 | `BufferableTransform` | Rewrites bufferable classes into a buffer-backed layout | With `@buffered` and similar |
| 8 | `MergeMatchArmTransformer` | Merges a default arm that matches the same value again | When the pattern applies |
| 9 | `FirstClassFunctionTransformer` | Turns functions used as values into class objects | Only with `funcToCls` |
| 10 | `Lifter` (second time) | Lifts the classes made by pass 9 | Only with `funcToCls` |
| 11 | `ClassParamFlattener` | `Foo(1, 2)(3)` → `new Foo(1, 2, 3)` | Classes with several parameter lists |
| 12 | `ReflectionInstrumenter` | Instruments staged modules so they can rebuild their IR | Staged modules only |

The last column comes from the source's settings and comments, not from running each case. On its own, `val sales = [3, 5, 8]` is barely touched. If a later line says `chart(sales)`, `BlockSimplifier` may inline the array into the call; as long as passes follow "rewrites preserve toLoc", the span survives, but a literal that is folded away loses it.

### 1.6 Code generation

`JSBuilder` pattern-matches IR into a pretty-printer `Document`; `compileModule` writes `<name>.mjs`. Immutable tuples and records are wrapped in `Object.freeze`. There is no linker: each file is an ES module, the runtime (`Runtime.mjs`) is imported automatically, and imported `.mls` files are compiled through the artifact cache. A Wasm backend (`codegen/wasm/`) is selected by `#config(target: ...)`.

```scala
// codegen/js/JSBuilder.scala
case Value.Lit(lit) => literal(lit)            // just the text "5"; r.toLoc unused
case tuple @ Tuple(mut, es) =>
  val inner = bracketed("[", "]", insertBreak = true)(es.map(argument).mkDocument(doc", # "))
  if mut then inner else doc"$freeze(${inner})"   // globalThis.Object.freeze([...])

// MLsCompiler.scala
val out = file.up / io.RelPath(file.baseName + ".mjs")
cctx.fs.write(out, je.stripBreaks.mkString(100))
```

`demo.mjs` ends up with only `globalThis.Object.freeze([ 3, 5, 8 ])`. The running program has no way to know that 5 was character 16. This is the one step where the location is lost, and the step the proposal changes.

![Code generation prints only the text, and the Loc is dropped here](img/stage6-codegen.svg)

### 1.7 See each stage yourself (DiffTests)

A DiffTest is a plain `.mls` file: put `:commands` before the code, and each stage's output is written back into the same file as `//│` lines.

1. Install a JDK and sbt (the README recommends coursier) and run `npm install` in the repo root.
2. Run `sbt`, then `ctest` once (it builds the JS dependencies), then `watch`. Every save re-runs the tests.
3. Add the block below to the end of `hkmc2/shared/src/test/mlscript/HkScratch.mls` and save.
4. Read the result with `git diff`; restore `HkScratch.mls` afterwards and do not commit it.

```text
:js
:loc
:pt
:elt
:lot
:sir
:soir
:sjs
val sales = [3, 5, 8]
```

| Command | Stage | Prints |
| --- | --- | --- |
| `:pt` | 1.2 Parse | Parsed tree |
| `:el` / `:elt` | 1.3 Semantic analysis | Elaborated term (text / tree) |
| `:r` / `:rt` | 1.3 Semantic analysis (resolver) | Resolved term (text / tree) |
| `:lot` | 1.4 IR generation | Lowered IR tree |
| `:sir` | 1.4–1.5 Before optimization | Lowered IR as text |
| `:showPipeline` | 1.5 Each pass | The IR after every pass |
| `:soir` / `:olot` | 1.5 After optimization | Optimized IR (text / tree) |
| `:sjs` | 1.6 Code generation | The generated JavaScript |
| `:loc` | With any tree printout | `loc[line:col-line:col]` next to every node with a span |
| `:dp` / `:de` / `:dl` | 1.2 / 1.3 / 1.4 | Debug traces; very long |

### Open questions (section 1)

- The `:loc :lot` output for `val sales = [3, 5, 8]` above is inferred, not run (sbt's Maven dependencies could not be downloaded here). Does `:loc` really print IR spans?
- Do all 18 passes keep `toLoc` in practice? A DiffTest with `chart(sales)` after `BlockSimplifier` inlining would show it.
- Is the Wasm backend in scope, or JavaScript only for now?

---

## 2. The solution in six parts (P1–P6)

Bidirectional editing splits into six parts. The figure places each part, and each must-change item (S1–S7), on the compiler stage where it happens.

![The same stages, with P1–P6 and S1–S7 placed where they happen](img/fig2-parts.svg)

| Part | Decision | This proposal | Must change |
| --- | --- | --- | --- |
| P1 Scope | Which values the chart may edit | Number and string literals in arrays or records; `-3` counts as a literal; computed values are not draggable | S5 |
| P2 Flag | How to switch it on without changing today's output | `#config(trackSourceLocs: true)`, off by default | S1, S6 |
| P3 Capture from IR | Which properties to keep | File (relative path), line and column, offsets, and a hash of the file | S2, S3, S4 |
| P4 Carry | How the location travels into the running program | Attached to the array before `Object.freeze` (method E, section 3) | E1–E4 |
| P5 Output | What the host receives | `runtime.sourceLocOf(sales)` | E4 |
| P6 Edit back | How a drag becomes a source edit | Check the hash, replace `text[start, end)`, save, recompile | S7 |

P1, P4 and P6 are the easy ones to miss. P1 decides which chart elements are draggable at all. P4 decides whether a value still has a location after `filter` or an import. Without P6's staleness check, an edit made before the drag shifts the offsets, and the drag rewrites the wrong characters.

All must-change items:

| No. | Must change | Where | Why |
| --- | --- | --- | --- |
| S1 | Flag `trackSourceLocs` (P2) | `Config.scala`: field, `Config.default`, `parseField` | Default output must stay byte-identical, or hundreds of DiffTest outputs change |
| S2 | Turn a `Loc` into `{file, start, end, line, col}` (P3) | Helper using `origin.fph.getLineColAt` and `origin.startLineNum` | `Loc` holds offsets only; offsets are for editing, line and column for display |
| S3 | Relative file path (P3) | Helper using `Origin.fileName` and `config.baseDir` | Absolute paths differ per machine and would end up in output and tests |
| S4 | Source hash (P3, P6) | `ParserSetup` in `MLsCompiler.scala`, right after the file is read | The host uses it to tell whether the locations are stale |
| S5 | Negative literals (P1) | `codegen/Lowering.scala`, where unary operators are lowered | `-3` is `-` applied to `3`; record the span of the whole `-3` |
| S6 | A DiffTest file (P2) | New `hkmc2/shared/src/test/mlscript/codegen/SourceLocs.mls` | Shows the generated JS and proves the output is unchanged with the flag off |
| S7 | Host edit and staleness check (P6) | mlstudio, not the compiler | Edit only if the hash matches; otherwise recompile first |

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

|  | `demo.mls` | Generated `demo.mjs` |
| --- | --- | --- |
| Off (default) | `val sales = [3, 5, 8]` | `sales = globalThis.Object.freeze([ 3, 5, 8 ]);`, identical to today |
| On | `#config(trackSourceLocs: true)` + the same line | `sales = globalThis.Object.freeze(runtime.attachMetadata([ 3, 5, 8 ], "demo.mls", 1, 13));` |

Who turns it on: either the user writes the line at the top of the file, or mlstudio sets `trackSourceLocs = true` through the compiler API when it compiles for preview. The host must not insert the `#config` line in front of the text it compiles: every offset after it would shift by that line's length. S6, a new DiffTest, proves that the output is unchanged with the flag off.

### P3 Capture from IR: which properties to keep

| Property | From | Used for |
| --- | --- | --- |
| `path` | `Origin.fileName`, relative to `config.baseDir` (S3) | Which file to edit; stable across machines |
| `line`, `col` | `origin.fph.getLineColAt(spanStart)` (S2) | The supervisor's format; display and VS Code positions |
| `start`, `end` | `Loc.spanStart`, `Loc.spanEnd` | The exact range to replace |
| `hash` | the file text, in `ParserSetup` (S4) | Detecting stale locations before an edit |

The array's own location is not enough to edit one element: knowing that `[` is at line 1, column 13 does not say where the 5 is. Each element's position has to be captured as well (see the open questions).

Scala and JavaScript string indices both count UTF-16 code units, so offsets go straight into VS Code's `document.positionAt(offset)`. `getLineColAt` is 1-based and VS Code is 0-based, so the host subtracts 1.

### P4 Carry: into the running program

This is where the five methods in section 3 differ. The recommended method, E, attaches the location to the array itself, just before it is frozen:

```javascript
sales = globalThis.Object.freeze(runtime.attachMetadata([ 3, 5, 8 ], "demo.mls", 1, 13));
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

## 3. Five methods for locating the source of a value

### 3.1 Background: bidirectional transformations and their two laws

A bidirectional transformation (a *lens*) links a source S and a view V with two functions:

- `get : S → V` computes the view. For us: run the program and draw the chart.
- `put : V × S → S` takes the edited view and the original source and computes a new source. For us: write a drag back into the code.

A well-behaved lens obeys two laws:

- **GetPut**: `put(get(s), s) = s`. If the chart was not edited, writing it back leaves the code unchanged.
- **PutGet**: `get(put(v, s)) = v`. After writing back and running again, the chart shows exactly what the user dragged to.

Both are required, but **PutGet is the one a drag can break**. Replacing a literal satisfies both: `get` reads the literal, `put` replaces `text[start, end)`. PutGet fails once the value passes through a function. Take `val big = filter(sales, x => x > 4)`, which gives `[5, 8]`. If the user drags the 5 to 2 on the chart of `big`, the edit `sales = [3, 2, 8]` is correct, but after re-running, 2 no longer passes `x > 4` and disappears from the chart. Two ways to handle it:

- **Limit the drag range**: the element passed `x > 4`, so the chart does not let it go to 4 or below (the Declarative Dragging idea).
- **Ask the user**: "Change the 5 in `sales` to 2 (it will disappear from the chart), or relax the condition?"

**Prior art.** No mainstream language makes output-to-source editing automatic. Working systems do two things: the compiler stamps runtime values with their source location, and a tool rewrites the source at that location and recompiles.

| System | Output → code | What we can borrow |
| --- | --- | --- |
| [Babel JSX source transform](https://babeljs.io/docs/babel-plugin-transform-react-jsx-source) (React dev mode) | Each element gets `__source: {fileName, lineNumber, columnNumber}`; DevTools jumps to that line | Compile-time stamping of runtime objects behind a dev-only flag: methods B and E |
| Source maps (v3) | Maps a generated JS position back to a source position, for debuggers | The same mapping at code generation: method D |
| HMR / React Fast Refresh | None (code → UI only); the bundler recompiles the changed module and swaps it in | Our run-on-save loop already does this half |
| [Sketch-n-Sketch](https://arxiv.org/abs/1507.02988) (PLDI 2016) | Drag a shape; values carry traces to literals; it solves for new literal values | "Only change literals, found by location" as the first rule |
| [Bidirectional Evaluation with Direct Manipulation](https://arxiv.org/abs/1809.04209) (OOPSLA 2018) | Retraces the evaluation and synthesizes a program change | C+'s backward solving is a simplified version |
| [Declarative Dragging](https://declarative-dragging.github.io/D2.pdf) | The app declares which states a drag may reach | Limiting drag ranges to keep PutGet |

Lens research in brief: Boomerang (POPL 2008) builds string lenses from small hand-written combinators; Optician ([POPL 2018](https://arxiv.org/abs/1710.03248)) synthesizes them from examples; edit lenses (POPL 2012) pass edits such as "element 1 is now 6" instead of whole states, which is the shape a drag already has; Cambria (Ink & Switch, 2021) applies edit lenses to schema versions; BiGUL and HOBiT guarantee the laws in Haskell.

### 3.2 The five methods compared

All methods share P1, P2 and P6. They differ in where they capture the location (P3), how they carry it (P4), and what the host gets (P5).

| Method | Captured at | Carried as | Host gets | After an import | After `filter` / `map` | Changes program meaning | Compiled JS for `val sales = [3, 5, 8]` | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | Semantic analysis | Side file `.locs.json` | `locs["sales[1]"]` | lost | lost | no | `Object.freeze([3, 5, 8])` unchanged, plus `demo.locs.json` | **Not acceptable** |
| B | IR, before optimization | `WeakMap`: array → location table | `locOf(sales)` | kept | lost | no | `SourceLocs.register(Object.freeze([3, 5, 8]), [{start: 13, …}, …])` | Workable |
| C | IR, before optimization | Each number replaced by a wrapper object | `x.loc` on the number | kept | **kept** | **yes** | `Object.freeze([Located.mk(3, {…}), Located.mk(5, {…}), Located.mk(8, {…})])` | Workable, high risk (phase 2) |
| C+ | IR; operators instrumented too | Wrappers + provenance tree | `x.prov`, solvable backwards | kept | **kept; arithmetic results draggable** | **yes** | As C, and `x * 2` becomes `Tracked.mul(x, 2)` | Phase 3 |
| D | Code generation | `.mjs.map` file | JS line/col → source line/col | n/a | n/a | no | `Object.freeze([3, 5, 8])` plus `//# sourceMappingURL=demo.mjs.map` | **Not acceptable** |
| E | Code generation | Property on the array, attached before freeze | `sourceLocOf(sales)` | kept | lost | no | `Object.freeze(runtime.attachMetadata([3, 5, 8], "demo.mls", 1, 13))` | **Most aligned** (phase 1) |

The reason for rejecting A (`chart(filter(sales, ...))` loses its link) partly applies to B and E too: they fix imported values, but `filter` returns a new array with no locations. Only C and C+ keep locations through `filter` and `map`, at the cost of changing how the program behaves.

### A. Front-end location index (semantic analysis): not acceptable

Locations are stored only in a "static name → span" side file, so the host must know which name it is charting. `chart(sales)` works, but `chart(filter(sales, ...))` or a value imported from another module loses its link.

- Capture: walk the Term tree after semantic analysis and record each literal's path, e.g. `"sales[1]" → Loc(16, 17)`.
- Carry: not through the running program; a `<name>.locs.json` beside the `.mjs`.
- Output: the host reads `locs.json` and looks up by name.

| Where | Change |
| --- | --- |
| `semantics/Elaborator.scala` (`case lit: Literal =>`) | Read spans from the `Term.Lit`s made here |
| `CompilerCtx.scala` (after `val artifactConfig = …`) | With the flag on, build the index from the elaborated block |
| `MLsCompiler.scala` (next to `cctx.fs.write(out, jsStr)`) | Write `<name>.locs.json` beside `<name>.mjs` |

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

| Code | Plain 5 | Wrapped 5 |
| --- | --- | --- |
| `x + 1`, `x < 8`, `Math.max(...sales)` | 6, true, 8 | same (via `valueOf`) |
| `x === 5` | true | **false** |
| `if x is 5 then …` | matches | **does not match** (compiles to `x === 5`) |
| `typeof x` | `"number"` | **`"object"`** |
| `JSON.stringify(sales)` | `[3,5,8]` | **three objects** |

| Where | Change |
| --- | --- |
| `codegen/BlockTransformer.scala` (`applyResult`) | A new pass wraps each `Value.Lit` in a tuple or record in `Located.mk(value, loc)` |
| `test/mlscript-compile/Runtime.mls` | New `Located` class |
| `test/mlscript-compile/Rendering.mls` | Render a `Located` as a plain number |
| `codegen/js/JSBuilder.scala` (`case Case.Lit(lit) =>`, `"==="`) | Unwrap before pattern matching and equality |

If adopted, enable it only for Studio's preview runs, never for exported code.

### C+. Tracked values with a provenance tree (extension of C)

C+ also records how each number was computed: with the flag on, `+ - * /` build a provenance tree as they compute. On a drag, the system solves backwards along that tree and rewrites only the source literal at its root.

```typescript
type Span = { start: number; end: number }
type Prov =
  | { kind: "Literal";  span: Span }                    // a literal in the source; can be rewritten
  | { kind: "Const" }                                   // no span; cannot be changed
  | { kind: "Unary";    op: string; arg: TrackedVal }   // e.g. -x
  | { kind: "BinOp";    op: string; left: TrackedVal; right: TrackedVal } // e.g. x * 2
  | { kind: "External"; sourceId: string }              // e.g. a cell of a CSV file
type TrackedVal = { value: number; prov: Prov }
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

| Operation | Solve for `a` (target `v`, other side fixed at `c`) |
| --- | --- |
| `a + c` | `a = v − c` |
| `a − c` / `c − a` | `a = v + c` / `a = c − v` |
| `a × c` | `a = v ÷ c` (c ≠ 0) |
| `a ÷ c` | `a = v × c` |
| `−a` | `a = −v` |
| `x * 0`, `round`, `max`, comparisons | not invertible, not draggable |

Update policy: change data rather than formulas (constants inside lambdas are fixed); let users freeze literals, as in Sketch-n-Sketch; ask when still ambiguous; warn when one literal is used in several places.

Three classic problems: **control flow** (in `if x > 4 then 10 else 20`, the 10 was chosen because of x; mark it not draggable), **aggregation** (dragging `sum(sales)` has no single answer; not draggable in the first version), and **performance** (an object and a tree per number; mitigate with instrumentation only in preview, or lazy provenance: re-run with tracking only when the user grabs an element).

| Where | Change |
| --- | --- |
| `codegen/Lowering.scala` (built-in binary operators) | With the flag on, lower `a * b` to `runtime.Tracked.mul(a, b)`, likewise `+ - /` |
| `test/mlscript-compile/Runtime.mls` | `TrackedVal` and `add`, `mul`, …, building `BinOp` nodes |
| mlstudio (host) | Backward solver and update policy, then P6 writes back |

### D. Source map (code generation): not acceptable as a drag solution

While `JSBuilder` prints each `Result` with a `toLoc`, record "JS line/col → MLscript line/col" and write a standard Source Map v3 file. The running program never sees `.mjs.map`, so a chart holding `sales` cannot learn where 5 is. D is kept only as a possible later debugging feature (breakpoints in `.mls` files, mapped error stacks).

| Where | Change |
| --- | --- |
| `codegen/js/JSBuilder.scala` | Record a mapping whenever a `Result` is printed |
| `utils/document/Document.scala` (`mkString`) | Report the output line/col of each piece of text; the largest part of the work |
| `MLsCompiler.scala` | Write `<name>.mjs.map` and append `//# sourceMappingURL=` |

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

| Marker | Where | Change |
| --- | --- | --- |
| E1 | `codegen/js/JSBuilder.scala` (`case tuple @ Tuple(mut, es) =>`) | With the flag on and a `toLoc`, wrap the array in `runtime.attachMetadata(…)`, then `freeze` |
| E2 | `codegen/js/JSBuilder.scala` (`case Record(mut, flds) =>`) | Same for records |
| E3 | New helpers in `JSBuilder.scala` | Print path, line and column (S2, S3), and element positions if adopted |
| E4 | `test/mlscript-compile/Runtime.mls` | Add `attachMetadata` and `sourceLocOf` (see P5) |

Generated JS (line 1, `[` at column 13):

```javascript
sales = globalThis.Object.freeze(runtime.attachMetadata([ 3, 5, 8 ], "demo.mls", 1, 13));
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

| Phase | Method | Draggable values | Provenance | Main work |
| --- | --- | --- | --- | --- |
| 1 | E (the supervisor's `attachMetadata` format) | Literals in arrays and records | Literal only | S1–S7, E1–E4 |
| 2 | C | Literals after `filter`, `map`, sorting and indexing | Literal, travelling with the value | Wrapper class, rendering, equality, typing |
| 3 | C+ | Results of `+ - * /` | Literal, Unary, BinOp | Instrumented operators, backward solver, update policy |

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

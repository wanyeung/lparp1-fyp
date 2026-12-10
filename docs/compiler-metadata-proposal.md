# Proposal: source locations on values, from the compiler

Status: draft for discussion with Lionel. No compiler change made yet.

## Goal

Today `library/service/Source.mls` re-reads the `.mls` text to find the literal behind a grid cell (`Source.locate` walks brackets, strings and commas). We would rather have the compiler tell us: every literal value carries the file and span it was written at, so an edit becomes "replace this span".

## Where we are in hkmc2

`runtime/VERSION.md` pins hkmc2 at `1a86e1c` (branch `hkmc2`, 2 Sep 2026); all references below are to that commit (`hkmc2/shared/src/main/scala/hkmc2/`).

| Phase | `[["Tea", 30]]` becomes | Location |
|---|---|---|
| Parser | `Tree.Tup`, `Tree.StrLit`, `Tree.IntLit` | Every tree has a `Loc(spanStart, spanEnd, Origin)`; `Origin` holds the file and a line/column helper (`fph.getLineColAt`, 1-based) |
| Elaborator (`semantics/Elaborator.scala`) | `Term.Tup(fields)(tree)`, `Term.Lit(lit)`; records become `Term.Rcd` via `mkBlk` | Kept: `Tup` holds its tree, `Lit` holds the literal tree. `Rcd` has no tree, so its span covers the fields but not the braces |
| Lowering (`codegen/Lowering.scala` l.741, 791, 1109) | `Value.Lit(lit)`, `Tuple(mut = false, args)`, `Record(...)`; nested parts are bound to temporaries (ANF) | `Value.Lit` keeps the literal's span. `Tuple`/`Record` get no span of their own, and their elements are now temporaries, so the array's span is **lost here** |
| ~20 passes (`CompilationPipeline.scala`): lifting, handlers, simplifier, … | same nodes, sometimes rebuilt | `BlockTransformer` copies spans when it rebuilds a `Tuple` or `Record` (`withLocOf(r)`, l.176) |
| JS codegen (`codegen/js/JSBuilder.scala` l.384–406) | `globalThis.Object.freeze([...])` | Has whatever span the node still has |

There is precedent for this: `source.line` and `source.file` (Elaborator l.1020) and `assert` (l.1407) already bake file and line into generated code, and classes already get `static [definitionMetadata] = [kind, name]`.

## Three places to attach metadata

**A. Elaborator: rewrite the literal into a call.** Turn `[...]` into `runtime.attachMetadata([...], file, line, col)` at elaboration, as `assert` does.
- Files: `Elaborator.scala`, `Runtime.mls`. About 40 lines.
- Locations are read straight from the tree, so they are always right.
- Risks: `Tup` is also used for argument lists, parameters and patterns, so every case must tell "a value" from "syntax that looks like a tuple". The type checker and every later pass now see a call instead of a tuple, which blocks constant folding and the deforestation pass. Numbers and strings would need boxing (`new Number(30)`).

**B. Lowering: emit the call in the IR.** Same idea one phase later: lower `Term.Tup` to `Call(runtime.attachMetadata, [Tuple(...), loc])`.
- Files: `Lowering.scala`, `Runtime.mls`. About 40 lines.
- Lowering knows that the term is a value, so argument lists are not affected.
- Risks: the simplifier treats the call as impure unless we mark it, so it stops propagating and inlining around literals; the `Tuple` shape that other passes match on is hidden. Same problem with numbers.

**C. JS codegen, with lowering keeping the span (recommended).** Lowering only records where each node came from; `JSBuilder` writes the metadata when it prints a tuple or record.
- Files: `Elaborator.scala` (give `Rcd` the span of its braces, ~3 lines), `Lowering.scala` (`.withLocOf(t)` on `Tuple`/`Record`, ~4 lines), `JSBuilder.scala` (wrap the frozen literal, ~30 lines), `Config.scala` (an opt-in flag, ~3 lines), `Runtime.mls` (`attachMetadata`, ~10 lines). About 50 lines, plus diff tests.
- Spans survive the passes because `BlockTransformer` already copies them. If a pass builds a fresh tuple without one, we just get no metadata, and the value shows as read-only. It degrades safely.
- The IR is unchanged, so the optimiser and type checker behave exactly as today. With the flag off, the output is byte-for-byte the same.
- Risks: output size; spans that a pass drops silently (we need tests that fail if a literal loses its span).

### Numbers, strings, arrays and records

JavaScript cannot attach properties to `30` or `"Tea"`. Boxing them (`new Number(30)`) breaks things: `typeof x === 'number'`, `Number.isInteger(x)` (which is how hkmc2 compiles `x is Int`, `JSBuilder` l.840), `===`, and our own `Primitive.build`, which would see an object. So in all three options we propose that **the container carries the spans of its scalar elements**. Arrays and records get their own span plus one span per element (`null` where the element is itself a container, which carries its own). A scalar bound directly to a top-level `val` (`val total = 75`) has no container; see the open questions.

The metadata is a non-enumerable property under `Symbol.for("mlscript.sourceLocation")`, attached before `Object.freeze`. `Object.entries`, `JSON.stringify` and rendering ignore symbol keys, so existing code is unaffected.

## Recommendation: C

It is the smallest change, it leaves the IR and every optimisation alone, it is opt-in, and it fails safely. A span is `[line, col, endLine, endCol]`, 1-based and end-exclusive, with the file relative to the project root as `assert` already does it. For a file `demo/table.mls` whose first line is `val sales = [["Tea", 30]]`:

```js
const sourceLocation = globalThis.Symbol.for("mlscript.sourceLocation");
tmp = globalThis.Object.freeze(runtime.attachMetadata([
  "Tea",
  30
], "demo/table.mls", [1, 14, 1, 25], [[1, 15, 1, 20], [1, 22, 1, 24]]));
tmp1 = globalThis.Object.freeze(runtime.attachMetadata([
  tmp
], "demo/table.mls", [1, 13, 1, 26], [null]));
sales = tmp1;
```

Records are the same, with the element spans keyed by field name.

## What changes in our library

- **`Source.locate` goes away**, along with `descend`, `inArray`, `inRecord`, `valueEnd`, `bindingValue` and `origin`. `Primitive.build` reads the span from each container as it walks the value, and gives every leaf cell its span from the parent's element list. A node carries `span` instead of relying on `path` for edits.
- **`SourceEdit.at(source, span, text)`** turns line/column into an offset and replaces that slice. It still type-checks the typed text against the old literal (`SourceEdit.literal`), and it refuses the edit if the text at the span no longer looks like that literal (e.g. the file changed after compiling).
- **Imported values become editable.** `val sales = table.grid` is the same frozen array, so its span already says `demo/table.mls`. The host opens that file, applies the edit, saves and recompiles both files. `origin` becomes "span file differs from this file". Values computed at run time (`map`, arithmetic) have no span, so they are read-only, more reliably than our text heuristic.
- Chart drag uses the same cell spans in place of `paths`. Ordering by `Source.position` becomes ordering by span line.
- Still text-based, on purpose: `Scope` (cursor to declaration), `SourceEdit.move` (reorder `val`s) and turning a list into a table (now given the container span).

## Open questions for Lionel

1. Is codegen (C) acceptable, or do you prefer the metadata to be visible in the IR (A or B)?
2. Are you happy for scalars to be located through their container instead of boxing with `new Number`, given that boxing breaks `x is Int`?
3. Where should top-level scalars (`val total = 75`) go: a per-file table such as `runtime.registerLocations(file, { total: [...] })`, or something else?
4. Span format: start only (your example) or start and end? We need the end to replace text without re-parsing. Line/column or raw offsets?
5. Should this be behind a `Config` flag, and should it reach upstream `hkmc2` or stay in our bundled `runtime/compiler/MLscript.mjs`? Who rebuilds the bundle?
6. Mutable literals (`mut [...]`): attach metadata, or skip because the value can change at run time?
7. Negative numbers (`-5`) and string literals with escapes: should the span cover the minus sign and the quotes? We assume yes.
8. Which passes are known to rebuild tuples without the span (deforestation, lifter)? Is a test that every value literal keeps its span reasonable?

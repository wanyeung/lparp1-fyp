# Proposal: Vega-Lite-style chart specs in MLscript

Following the last meeting: Arpit suggested a Vega-Lite-style spec in place of our own chart record, and Lionel said a chart's data should be the value itself, not a string name. This note sets out what we have now, how it would look in the new form, how dragging would map back to the source, and what still needs a decision.

## 1. What we have now

| Form | Where | Fields |
|---|---|---|
| Chart value | every use case | `{ chart: "Bar", source: "trials", x: "trial", ys: ["length"] }`. `chart` is a family name, `source` the **key** of a table, `x` a column name, `ys` one or more column names |
| Document entry | `Document.chart(...)`, tests only | `chart(family, name, source, x, ys)`, the same fields |
| Resolved node | built by `Document.chartNode`, read by `Marks.js` | `{ chart, source, x, labels, series: [{ name, values, paths }] }` |

Families in the fixtures on `feature/mvp-skeleton`: `Bar` (13 charts), `Line` (6, several with 2–3 series) and `Pie` (1). `Marks.js` can draw ten: `bar`, `column`, `pie`, `donut`, `radar`, `line`, `area`, `step`, `scatter` and `lollipop`, and the reader can switch between them.

## 2. Proposed form

`mark` names the visual mark; `encoding` maps each visual channel to a `field` and a measurement type; the data is the table value itself.

**Two MLscript constraints.** `data` and `type` are reserved words, so `{ data: ..., type: ... }` does not parse, quoted or not. The proposal uses `values` (Vega-Lite's inline `data.values`, lifted one level) and `measure` (Vega-Lite's own name for `type` is "measurement type").

**Bar**
```
before  val lengths = { chart: "Bar", source: "trials", x: "trial", ys: ["length"] }
after   val lengths = { mark: "bar", values: trials,
          encoding: { x: { field: "length", measure: "quantitative" },
                      y: { field: "trial",  measure: "ordinal" } } }
```
Quantitative on `x` gives horizontal bars (our `bar`); on `y`, vertical bars (our `column`).

**Line** (several series)
```
before  val drawdownChart = { chart: "Line", source: "drawdowns", x: "Month", ys: ["Defensive", "Balanced", "Growth"] }
after   val drawdownChart = { mark: "line", values: drawdowns,
          transform: [{ fold: ["Defensive", "Balanced", "Growth"] }],
          encoding: { x: { field: "Month", measure: "ordinal" },
                      y: { field: "value", measure: "quantitative" },
                      color: { field: "key", measure: "nominal" } } }
```

**Pie**
```
before  val share = { chart: "Pie", source: "_sales", x: "item", ys: ["units"] }
after   val share = { mark: "arc", values: _sales,
          encoding: { theta: { field: "units", measure: "quantitative" },
                      color: { field: "item",  measure: "nominal" } } }
```

The other families: `area` → `mark: "area"`; `step` → `line` with `interpolate: "step-after"`; `scatter` → `point`; `donut` → `arc` with `innerRadius`. `radar` and `lollipop` have no single Vega-Lite mark and would stay our own extensions.

## 3. Dragging back to the source

- **What is editable:** the quantitative positional channel (`x` or `y` for bars, `y` for line, area and point, `theta` for arcs). Nominal and ordinal channels are not dragged; they label the marks.
- **What is not:** a field produced by a transform (`aggregate`, `calculate`) or a row the program computed. These are drawn read only, as computed cells are today.
- **Today (prototype):** a dragged bar knows its row and field. We find the table node that holds that **same row array** (identity, not equality), and its cell path, for example `["trials", 3, 2]`, goes through the existing `Source.locate` → `SourceEdit.at` edit, unchanged.
- **With compiler metadata (the plan):** following Lionel's suggestion, the compiler wraps each literal, numbers included, in an object (as `new Number(102.4)` does) and attaches `{ file, line, column }` to it. A drag then reads the location from `values[row][col]` itself. This removes the identity search and the ambiguity when two names share one table, and it works across files. It also fits the read-only rule: arithmetic on a wrapped number gives a plain number, so a computed value carries no location and cannot be dragged.
- **Points to check with wrapping:** a wrapped value is an object, so `===` between two equal numbers is false, `new Number(0)` is truthy, and `typeof` gives `"object"`. Code that compares values or checks for zero, and MLscript patterns such as `is Str` (used by `Primitive.isText`), need checking against wrapped values.
- **Alternatives considered:**
  - *Row-level:* the compiler puts one location per element on the enclosing row array. Values stay plain numbers, but a scalar outside a table (an atom) has no row to hold it, and a row rebuilt by the program loses its locations.
  - *Side table:* the compiler emits a separate map from path to location. Values are untouched, but the map has to be keyed by path, which brings back the path walking we want to remove, and it must be kept in step with imports.

## 4. What changes in `Marks.js`

**Can stay:** the drawing code for all ten families, the drag handlers, `postPatch`/`toEdit` (a drag is still an ordinary cell edit), `barsOf`, and the resolved node shape `{ chart, labels, series: [{ name, values, paths }] }`. The prototype needed no change to `Marks.js`, because `Document` translates the spec into this shape.

**Must change** (for the full move and D3):
- Take channels from `encoding` rather than from the family name and fixed `labels`/`series` slots, for example orientation and which channel can be dragged.
- Choose scales from `measure` (`d3.scaleBand` for nominal and ordinal, `d3.scaleLinear` for quantitative) instead of guessing whether labels look numeric (`isNumber`).
- Draw several series from `color` rather than one `series` entry per `ys` column.
- Replace the hand-built `el`/`svgEl` drawing with D3 selections.
- Decide what the family switcher does: it would now change `mark` and possibly `encoding`.

## 5. Open questions for the team

1. Keys: are `values` and `measure` acceptable, or should we ask for quoted keys in MLscript, or write specs through helper functions?
2. Data shape: keep tables as a header row plus rows, or move to lists of records, which Vega-Lite expects natively?
3. Several series: `fold` plus `color` as above, or a shorter `y: { fields: [...] }` of our own?
4. Metadata: does the compiler wrap every literal or only those inside tables, and does the library need a helper to unwrap values where plain ones are expected?
5. Should dragging a chart over an imported table edit the other file, now that metadata would make that possible?
6. Which transforms are in scope (filter, sort, aggregate), and which make a chart read only?
7. Do we keep `radar` and `lollipop` as extension marks?
8. Migration: how long do both forms live together, and do we convert the use cases by hand or with a script?

## 6. Prototype

Branch `eunseo/chart-spec-proposal`.

**Covers**
- `{ mark: "bar", values, encoding: { x, y } }` alongside the old form. `Primitive.isChart` accepts either; `Document.chartNode` sends a spec to the new `barNode`.
- Data is the table value. Labels and values are read from it; each bar's cell path comes from the table node holding that same row (`Primitive.holding`). Rows the program computed, and imported rows, cannot be dragged.
- Orientation follows `measure`, as in Vega-Lite.
- `lengths` in `test/fixtures/usecases/experiment-measurements.mls` is converted; it looks and drags as before.
- One new test in `test/features.test.mjs`.

**Does not cover**
- Any mark other than `bar` (an unsupported spec shows as "Not found"), several series, `color`, `transform` or `aggregate`.
- Compiler metadata: paths still come from identity plus `Source.locate`. If two names share one table, the first wins.
- Any change to `Marks.js`, the drawing library, the compiler or `runtime/`.

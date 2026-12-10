# D3Manipulation

Direct manipulation of charts. Dragging a bar or a point changes the value behind it.

## Marks.js

Charts are drawn with [D3](https://d3js.org/). The page loads `d3.min.js` and this file mounts every `.chart[data-chart]`. When the table was imported, the chart section names that `.mls` file and the button opens it.

A right-click opens the context menu from Visualization by Demonstration ([`d3-context-menu.js`](https://github.com/BahadorSaket/VbD/blob/master/js/AdditionalWidgets/d3-context-menu.js)), adapted for D3 7 so the event is the listener argument. The menu shows the mark's existing path and the chart types. Choosing a type redraws the chart in the page and does not write the file.

A drag uses `d3.drag`. On release it posts `{ type: 'patch', path, value }`. `toEdit` turns that into the same `{ type: 'edit', path, kind, row, col, text }` message a cell edit sends. The path is the one `Document` already stored on the value, so this folder does not parse the `.mls` file.

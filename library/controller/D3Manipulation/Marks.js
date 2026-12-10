// Draws the chart nodes from Document. D3 places the marks and reads the pointer.
// The host inlines d3.min.js before this file, because the webview forbids a network load and an import.
// MLscript still owns the numbers. A drag writes back through the cell path already stored on each bar.
export const state = { editing: false, post: (message) => console.log(message) };

const SLICE_COLORS = ['#3794ff', '#3fb950', '#e5a119', '#f14c4c', '#a371f7', '#39c5cf', '#d18616', '#73c991', '#db61a2', '#8b949e'];
const CATEGORY_TYPES = ['bar', 'column', 'pie', 'donut', 'radar'];
const SERIES_TYPES = ['line', 'area', 'step', 'scatter', 'lollipop'];
const TYPES = [...CATEGORY_TYPES, ...SERIES_TYPES];

// The inlined D3 build attaches itself to globalThis. This file does not import it.
function d3() {
  const lib = globalThis.d3;
  if (!lib || typeof lib.select !== 'function') throw new Error('D3 is not loaded');
  return lib;
}

// VbD's d3-context-menu, for D3 7: the event arrives as the listener argument.
// https://github.com/BahadorSaket/VbD/blob/master/js/AdditionalWidgets/d3-context-menu.js
function contextMenu(lib) {
  return function (menu) {
    return function (event, data) {
      const mark = event.target ? lib.select(event.target).datum() : data;
      const items = typeof menu === 'function' ? menu(mark || data) : menu;
      const update = lib.select('body').selectAll('.d3-context-menu').data([1]);
      const box = update.enter().append('div').attr('class', 'd3-context-menu').merge(update);
      box.html('');
      box.append('ul').selectAll('li').data(items).enter().append('li')
        .text((item) => (typeof item.title === 'string' ? item.title : item.title(mark || data)))
        .on('click', (click, item) => {
          click.stopPropagation();
          item.action(click.currentTarget, mark || data);
          box.style('display', 'none');
        });
      lib.select('body').on('click.d3-context-menu', () => box.style('display', 'none'));
      box.style('left', event.clientX + 'px').style('top', event.clientY + 'px').style('display', 'block');
      event.preventDefault();
      event.stopPropagation();
    };
  };
}

// The first row is the mark's label, value and source path. Choosing a type only redraws; the .mls record stays as it was.
function markMenu(mark, chooseType) {
  const items = [];
  if (mark && mark.label != null) {
    const where = Array.isArray(mark.path) ? mark.path.join(' · ') : '';
    items.push({
      title: mark.label + ' · ' + shown(mark.value) + (where ? ' · ' + where : ''),
      action() {},
    });
  }
  for (const name of TYPES) items.push({ title: name, action() { chooseType(name); } });
  return items;
}

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  const props = attrs || {};
  Object.keys(props).forEach((key) => {
    const value = props[key];
    if (value == null || value === false) return;
    if (key === 'class') node.className = value;
    else if (key === 'value') node.value = String(value);
    else if (key === 'text') node.textContent = String(value);
    else if (key.indexOf('on') === 0 && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  });
  const list = Array.isArray(children) ? children : children == null ? [] : [children];
  list.forEach((child) => {
    if (child == null || child === false) return;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  });
  return node;
}

function shown(value) {
  return value == null ? '—' : String(value);
}

function roundTo(value, decimals) {
  const factor = 10 ** (decimals || 0);
  return Math.round(value * factor) / factor;
}

// A quarter of headroom above the largest bar, so the longest mark does not touch the edge.
function chartScale(chart) {
  const values = chart.bars.map((bar) => Math.abs(bar.value || 0));
  return Math.max(1, ...values, 0) * 1.25;
}

function isNumber(label) {
  return String(label).trim() !== '' && Number.isFinite(Number(label));
}

// One plot frame for line, area, step, scatter and lollipop.
// A numeric x label is the x value. Any other label sits at 0, 1, 2, ... px and py turn those values into pixels.
function seriesFrame(chart) {
  const width = 640;
  const height = 250;
  const left = 48;
  const right = 18;
  const top = 16;
  const bottom = 30;
  const labels = chart.series[0].bars.map((bar) => bar.label);
  const numeric = labels.length > 0 && labels.every(isNumber);
  const xs = labels.map((label, index) => (numeric ? Number(label) : index));
  const values = chart.series.flatMap((entry) => entry.bars.map((bar) => bar.value)).filter((value) => value != null);
  const high = Math.max(0, ...values);
  const low = Math.min(0, ...values);
  const ymax = high > 0 ? high * 1.25 : 1;
  const ymin = low < 0 ? low * 1.25 : 0;
  let xmin = Math.min(...xs);
  let xmax = Math.max(...xs);
  if (xmin === xmax) { xmin -= 0.5; xmax += 0.5; }
  return {
    width, height, left, right, top, bottom, labels, numeric, xs, xmin, xmax, ymin, ymax,
    px: (x) => left + ((x - xmin) / (xmax - xmin)) * (width - left - right),
    py: (y) => height - bottom - ((y - ymin) / (ymax - ymin)) * (height - top - bottom),
  };
}

// Move the mark while the pointer is down. The source is written only when the pointer is released.
function bindDrag(lib, node, onMove, onEnd) {
  node.call(lib.drag()
    .on('start', (event) => { if (event.sourceEvent) event.sourceEvent.preventDefault(); })
    .on('drag', (event) => { if (!state.editing) onMove(event); })
    .on('end', () => { if (!state.editing) onEnd(); }));
}

// invert runs the scale backwards: pixels come in, a data value goes out, rounded to the column's decimals.
function pointerValue(lib, event, svg, invert, bar, clamp) {
  const point = lib.pointer(event.sourceEvent, svg);
  const raw = invert(point);
  if (!Number.isFinite(raw)) return bar.value || 0;
  return roundTo(clamp(raw), bar.decimals);
}

// Horizontal bars. scaleLinear maps a value to a width. datum(bar) keeps the path on the rect for the menu and the drag.
function drawBars(chart) {
  const lib = d3();
  const width = 640;
  const row = 26;
  const left = 150;
  const right = 64;
  const height = Math.max(row, chart.bars.length * row + 8);
  const scale = chartScale(chart);
  const x = lib.scaleLinear().domain([0, scale]).range([left, width - right]);
  const svg = lib.create('svg').attr('viewBox', '0 0 ' + width + ' ' + height).attr('class', 'series bars').attr('role', 'img').attr('aria-label', chart.title || '');
  chart.bars.forEach((bar, index) => {
    const y = 6 + index * row;
    const value = Math.max(0, bar.value || 0);
    svg.append('text').attr('x', left - 8).attr('y', y + 13).attr('text-anchor', 'end').text(bar.label);
    const rect = svg.append('rect')
      .datum(bar)
      .attr('class', bar.editable ? 'bar edit' : 'bar')
      .attr('x', x(0))
      .attr('y', y)
      .attr('width', Math.max(0, x(value) - x(0)))
      .attr('height', 16);
    const label = svg.append('text').attr('x', width - 8).attr('y', y + 13).attr('text-anchor', 'end').text(shown(bar.value));
    if (!bar.editable) return;
    let shownValue = bar.value;
    bindDrag(lib, rect, (event) => {
      shownValue = pointerValue(lib, event, svg.node(), (point) => x.invert(point[0]), bar, (raw) => Math.min(scale, Math.max(0, raw)));
      rect.attr('width', Math.max(0, x(shownValue) - x(0)));
      label.text(String(shownValue));
    }, () => postPatch(bar, shownValue));
  });
  return svg.node();
}

// Vertical bars. scaleBand gives each category a slot. scaleLinear maps the value to a height, and the drag uses y.invert.
function drawColumns(chart) {
  const lib = d3();
  const width = 640;
  const height = 220;
  const left = 36;
  const right = 12;
  const top = 16;
  const bottom = 36;
  const scale = chartScale(chart);
  const band = lib.scaleBand().domain(chart.bars.map((_, index) => String(index))).range([left, width - right]).padding(0.25);
  const y = lib.scaleLinear().domain([0, scale]).range([height - bottom, top]);
  const svg = lib.create('svg').attr('viewBox', '0 0 ' + width + ' ' + height).attr('class', 'series').attr('role', 'img').attr('aria-label', chart.title || '');
  svg.append('line').attr('class', 'grid').attr('x1', left).attr('x2', width - right).attr('y1', y(0)).attr('y2', y(0));
  chart.bars.forEach((bar, index) => {
    const value = Math.max(0, bar.value || 0);
    const rect = svg.append('rect')
      .datum(bar)
      .attr('class', bar.editable ? 'col edit' : 'col')
      .attr('x', band(String(index)))
      .attr('y', y(value))
      .attr('width', band.bandwidth())
      .attr('height', Math.max(0, y(0) - y(value)))
      .attr('fill', SLICE_COLORS[0]);
    svg.append('text').attr('x', band(String(index)) + band.bandwidth() / 2).attr('y', height - 10).attr('text-anchor', 'middle').text(bar.label);
    const label = svg.append('text').attr('x', band(String(index)) + band.bandwidth() / 2).attr('y', y(value) - 4).attr('text-anchor', 'middle').text(shown(bar.value));
    if (!bar.editable) return;
    let shownValue = bar.value;
    bindDrag(lib, rect, (event) => {
      shownValue = pointerValue(lib, event, svg.node(), (point) => y.invert(point[1]), bar, (raw) => Math.min(scale, Math.max(0, raw)));
      rect.attr('y', y(shownValue)).attr('height', Math.max(0, y(0) - y(shownValue)));
      label.attr('y', y(shownValue) - 4).text(String(shownValue));
    }, () => postPatch(bar, shownValue));
  });
  return svg.node();
}

// d3.line and d3.area build the path. curveStep makes the staircase. The circle is the mark that can be dragged.
function drawSeries(chart, type) {
  const lib = d3();
  const frame = seriesFrame(chart);
  const svg = lib.create('svg').attr('viewBox', '0 0 ' + frame.width + ' ' + frame.height).attr('class', 'series').attr('role', 'img').attr('aria-label', chart.title || '');
  const y = lib.scaleLinear().domain([frame.ymin, frame.ymax]).range([frame.height - frame.bottom, frame.top]);
  [0, 0.25, 0.5, 0.75, 1].forEach((fraction) => {
    const value = frame.ymin + fraction * (frame.ymax - frame.ymin);
    svg.append('line').attr('class', 'grid').attr('x1', frame.left).attr('x2', frame.width - frame.right).attr('y1', y(value)).attr('y2', y(value));
    svg.append('text').attr('x', frame.left - 6).attr('y', y(value) + 3).attr('text-anchor', 'end').text(String(Math.round(value * 100) / 100));
  });
  svg.append('line').attr('class', 'zero').attr('x1', frame.left).attr('x2', frame.width - frame.right).attr('y1', y(0)).attr('y2', y(0));
  frame.labels.forEach((label, index) => {
    svg.append('text').attr('x', frame.px(frame.xs[index])).attr('y', frame.height - 8).attr('text-anchor', 'middle').text(String(label));
  });
  chart.series.forEach((entry, order) => {
    const color = SLICE_COLORS[order % SLICE_COLORS.length];
    const points = entry.bars
      .map((bar, index) => ({ bar, x: frame.px(frame.xs[index]), y: bar.value == null ? null : y(bar.value) }))
      .filter((point) => point.y != null);
    if ((type === 'area' || type === 'line' || type === 'step') && points.length) {
      const line = lib.line().x((point) => point.x).y((point) => point.y);
      if (type === 'step') line.curve(lib.curveStep);
      if (type === 'area') {
        const area = lib.area().x((point) => point.x).y0(y(0)).y1((point) => point.y);
        svg.append('path').attr('class', 'area').attr('fill', color).attr('d', area(points));
      }
      svg.append('path').attr('class', 'line').attr('fill', 'none').attr('stroke', color).attr('d', line(points));
    }
    points.forEach((point) => {
      if (type === 'lollipop') {
        svg.append('line').attr('class', 'stem').attr('stroke', color).attr('x1', point.x).attr('x2', point.x).attr('y1', y(0)).attr('y2', point.y);
      }
      const dot = svg.append('circle')
        .datum(point.bar)
        .attr('class', point.bar.editable ? 'dot edit' : 'dot')
        .attr('cx', point.x)
        .attr('cy', point.y)
        .attr('r', point.bar.editable ? 5 : 3.5)
        .attr('fill', color);
      dot.append('title').text(entry.name + ' · ' + point.bar.label + ': ' + shown(point.bar.value));
      if (!point.bar.editable) return;
      let shownValue = point.bar.value;
      bindDrag(lib, dot, (event) => {
        shownValue = pointerValue(lib, event, svg.node(), (at) => y.invert(at[1]), point.bar, (raw) => raw);
        dot.attr('cy', y(shownValue));
      }, () => postPatch(point.bar, shownValue));
    });
  });
  return svg.node();
}

// d3.pie turns values into angles. d3.arc turns an angle into a slice. A donut is the same arc with a hole.
function drawPie(chart, type) {
  const lib = d3();
  const parts = chart.bars.map((bar) => Math.max(0, bar.value || 0));
  const total = parts.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return el('p', { class: 'muted', text: 'This chart needs a positive value before a pie can be drawn.' });
  const width = 320;
  const height = 320;
  const svg = lib.create('svg').attr('viewBox', '0 0 ' + width + ' ' + height).attr('class', 'series square').attr('role', 'img').attr('aria-label', chart.title || '');
  const arcs = lib.pie().sort(null)(parts);
  const arc = lib.arc().innerRadius(type === 'donut' ? 62 : 0).outerRadius(110);
  arcs.forEach((item, index) => {
    if (item.value <= 0) return;
    svg.append('path')
      .datum(chart.bars[index])
      .attr('d', arc(item))
      .attr('transform', 'translate(160,150)')
      .attr('fill', SLICE_COLORS[index % SLICE_COLORS.length])
      .append('title').text(chart.bars[index].label + ': ' + shown(chart.bars[index].value));
  });
  return svg.node();
}

// Spoke `index`, starting at the top. The radar chart does this itself. D3 has no scale for it here.
function polar(cx, cy, radius, index, count) {
  const angle = -Math.PI / 2 + (index / count) * Math.PI * 2;
  return { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle), angle };
}

// Rings and the outline are plain polygons. D3 creates the SVG and the circles.
function drawRadar(chart) {
  const lib = d3();
  const count = chart.bars.length;
  if (!count) return el('p', { class: 'muted', text: 'This chart has no points.' });
  const size = 320;
  const cx = 160;
  const cy = 150;
  const radius = 108;
  const scale = Math.max(1, ...chart.bars.map((bar) => Math.max(0, bar.value || 0)));
  const svg = lib.create('svg').attr('viewBox', '0 0 ' + size + ' ' + size).attr('class', 'series square').attr('role', 'img').attr('aria-label', chart.title || '');
  [0.25, 0.5, 0.75, 1].forEach((ring) => {
    const points = chart.bars.map((_, index) => polar(cx, cy, radius * ring, index, count)).map((at) => at.x + ',' + at.y).join(' ');
    svg.append('polygon').attr('class', 'grid').attr('points', points);
  });
  const dots = chart.bars.map((bar, index) => {
    const edge = polar(cx, cy, radius, index, count);
    svg.append('line').attr('class', 'grid').attr('x1', cx).attr('y1', cy).attr('x2', edge.x).attr('y2', edge.y);
    svg.append('text').attr('x', edge.x).attr('y', edge.y).attr('text-anchor', 'middle').text(bar.label);
    return { bar, index, at: polar(cx, cy, radius * (Math.max(0, bar.value || 0) / scale), index, count) };
  });
  const outline = dots.map((dot) => dot.at.x + ',' + dot.at.y).join(' ');
  svg.append('polygon').attr('class', 'area').attr('fill', SLICE_COLORS[0]).attr('points', outline);
  svg.append('polygon').attr('class', 'line').attr('fill', 'none').attr('stroke', SLICE_COLORS[0]).attr('points', outline);
  dots.forEach((dot) => {
    const spoke = polar(0, 0, 1, dot.index, count);
    const mark = svg.append('circle')
      .datum(dot.bar)
      .attr('class', dot.bar.editable ? 'dot edit' : 'dot')
      .attr('cx', dot.at.x)
      .attr('cy', dot.at.y)
      .attr('r', dot.bar.editable ? 5 : 3.5)
      .attr('fill', SLICE_COLORS[0]);
    mark.append('title').text(dot.bar.label + ': ' + shown(dot.bar.value));
    if (!dot.bar.editable) return;
    let shownValue = dot.bar.value;
    bindDrag(lib, mark, (event) => {
      const [px, py] = lib.pointer(event.sourceEvent, svg.node());
      const ratio = Math.min(1, Math.max(0, ((px - cx) * spoke.x + (py - cy) * spoke.y) / radius));
      shownValue = roundTo(ratio * scale, dot.bar.decimals);
      const at = polar(cx, cy, radius * ratio, dot.index, count);
      mark.attr('cx', at.x).attr('cy', at.y);
    }, () => postPatch(dot.bar, shownValue));
  });
  return svg.node();
}

function swatch(index) {
  const node = el('span', { class: 'swatch' });
  node.style.background = SLICE_COLORS[index % SLICE_COLORS.length];
  return node;
}

function legend(chart) {
  return el('div', { class: 'legend' }, chart.bars.map((bar, index) => el('span', {}, [
    swatch(index),
    bar.label + ' ' + shown(bar.value),
  ])));
}

function seriesLegend(chart) {
  return el('div', { class: 'legend' }, chart.series.map((entry, index) => el('span', {}, [swatch(index), entry.name])));
}

// Send a patch only when the number changed. The host turns it into the same edit a typed cell sends.
function postPatch(bar, value) {
  if (String(value) !== String(bar.expected) && String(value) !== String(bar.value)) {
    state.post({
      type: 'patch',
      path: bar.path,
      start: bar.start,
      end: bar.end,
      value: String(value),
      expected: bar.expected,
    });
  }
}

function drawCategory(chart, type) {
  if (type === 'column') return drawColumns(chart);
  if (type === 'pie' || type === 'donut') return drawPie(chart, type);
  if (type === 'radar') return drawRadar(chart);
  return drawBars(chart);
}

// A line-like chart is one shared plot. A bar, column, pie or radar is drawn once per series.
function renderChart(chart, type) {
  if (chart.error) return el('p', { class: 'missing', text: chart.error });
  const series = (chart.series || []).filter((entry) => entry.bars && entry.bars.length);
  if (!series.length) return el('p', { class: 'muted', text: 'No chart data.' });
  const plot = SERIES_TYPES.includes(type)
    ? [drawSeries({ ...chart, series }, type), seriesLegend(chart)]
    : series.flatMap((entry) => {
      const drawn = drawCategory({ title: entry.name, bars: entry.bars }, type);
      return drawn.tagName === 'svg' ? [drawn, legend({ bars: entry.bars })] : [drawn];
    });
  const file = chart.file ? ' · ' + chart.file : '';
  return el('section', {}, [
    el('p', { class: 'muted mono', text: (chart.source || '') + file + ' · ' + series.map((entry) => entry.name).join(', ') }),
    ...plot,
  ]);
}

function initialType(name) {
  const type = String(name).toLowerCase();
  return TYPES.includes(type) ? type : 'bar';
}

function decimalsOf(values) {
  return Math.max(0, ...values.map((value) => (String(value).split('.')[1] || '').length));
}

// A mark can be dragged only when Document stored a path. An imported cell has null, so it stays fixed.
function barsOf(series, labels) {
  const decimals = decimalsOf(series.values);
  return labels.map((label, index) => {
    const value = Number(series.values[index]);
    const finite = series.values[index] !== null && Number.isFinite(value);
    return {
      label: String(label),
      value: finite ? value : null,
      expected: finite ? value : null,
      editable: finite && Array.isArray(series.paths[index]),
      path: series.paths[index],
      decimals,
    };
  });
}

// The editor already understands this shape. There is no second way to change the file.
function toEdit(message) {
  return { type: 'edit', path: message.path, kind: 'atom', header: false, row: 0, col: 0, text: message.value };
}

// data-chart is the chart node Html wrote. The buttons change the type and paint() builds a new SVG.
function mountChart(host, node) {
  const model = {
    title: node.name,
    source: node.source,
    file: node.origin || '',
    series: node.series.map((series) => ({ name: series.name, bars: barsOf(series, node.labels) })),
  };
  let type = initialType(node.chart);
  const paint = () => {
    const buttons = TYPES.map((name) => el('button', {
      type: 'button',
      class: name === type ? 'on' : '',
      text: name,
      onclick: () => { type = name; paint(); },
    }));
    host.replaceChildren(el('div', { class: 'type-row' }, buttons), renderChart(model, type));
  };
  d3().select(host).on('contextmenu', contextMenu(d3())((mark) => markMenu(mark, (name) => { type = name; paint(); })));
  paint();
}

function mount(root) {
  root.querySelectorAll('.chart[data-chart]').forEach((host) => mountChart(host, JSON.parse(host.getAttribute('data-chart'))));
}

// Runs when this module loads, after the classic D3 script. api is the page's bridge back to the editor.
if (typeof document !== 'undefined' && document.querySelectorAll && globalThis.d3) {
  state.post = (message) => api.postMessage(toEdit(message));
  mount(document);
}

export { contextMenu, markMenu, postPatch, renderChart, barsOf, toEdit, mount, TYPES };

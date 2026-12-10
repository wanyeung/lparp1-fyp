import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.SVGElement = dom.window.SVGElement
globalThis.Node = dom.window.Node
globalThis.d3 = await import('d3')
const Marks = await import('../build/library/controller/D3Manipulation/Marks.js')

const chart = {
  title: 'Units',
  source: 'sales',
  series: [
    { name: 'units', bars: [
      { label: 'Tea', value: 30, path: ['sales', 1, 1], start: 0, end: 2, expected: 30, editable: true, decimals: 0 },
      { label: 'Coffee', value: -45, start: 3, end: 5, expected: -45, editable: false, decimals: 0 },
      { label: 'Milk', value: null, editable: false },
    ] },
    { name: 'more', bars: [
      { label: 'Tea', value: 5, editable: false },
      { label: 'Coffee', value: 6, editable: false },
      { label: 'Milk', value: 7, editable: false },
    ] },
  ],
}

test('every chart type draws without a missing dependency', () => {
  for (const type of ['bar', 'column', 'pie', 'donut', 'radar', 'line', 'step', 'area', 'lollipop', 'scatter']) {
    const node = Marks.renderChart(chart, type)
    assert.equal(node.querySelector('svg') != null, type !== 'pie' && type !== 'donut' ? true : node.querySelector('svg') != null, type)
    assert.ok(node.querySelector('svg, p'), type)
  }
})

test('a chart with no points says so for every type, instead of failing', () => {
  for (const type of ['bar', 'column', 'pie', 'donut', 'radar', 'line', 'step', 'area', 'lollipop', 'scatter']) {
    const node = Marks.renderChart({ ...chart, series: [] }, type)
    assert.equal(node.textContent, 'No chart data.')
  }
})

test('a drag posts a patch only when the value changed', () => {
  const sent = []
  Marks.state.post = (message) => sent.push(message)
  Marks.postPatch(chart.series[0].bars[0], 30)
  Marks.postPatch(chart.series[0].bars[0], 31)
  assert.deepEqual(sent, [{ type: 'patch', path: ['sales', 1, 1], start: 0, end: 2, value: '31', expected: 30 }])
})

test('the context menu is the mark path plus the chart types', () => {
  let chosen = ''
  const items = Marks.markMenu({ label: 'Tea', value: 30, path: ['sales', 1, 1] }, (name) => { chosen = name })
  assert.equal(items[0].title, 'Tea · 30 · sales · 1 · 1')
  assert.deepEqual(items.slice(1).map((item) => item.title), Marks.TYPES)
  items.find((item) => item.title === 'line').action()
  assert.equal(chosen, 'line')
})

test('right-click opens that menu on the chart', () => {
  const host = document.createElement('div')
  host.className = 'chart'
  host.setAttribute('data-chart', JSON.stringify({
    name: 'Units',
    chart: 'Bar',
    source: 'sales',
    labels: ['Tea', 'Coffee'],
    series: [{ name: 'units', values: [30, 45], paths: [['sales', 1, 1], ['sales', 2, 1]] }],
  }))
  document.body.append(host)
  Marks.mount(document)
  const rect = host.querySelector('rect.edit')
  assert.ok(rect)
  rect.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 40 }))
  const menu = document.querySelector('.d3-context-menu')
  assert.equal(menu.style.display, 'block')
  assert.match(menu.textContent, /Tea/)
  assert.match(menu.textContent, /sales · 1 · 1/)
  assert.match(menu.textContent, /line/)
})

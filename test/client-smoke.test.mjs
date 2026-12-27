/**
 * Headless verification of both plugin faces, since this environment has no
 * browser control.
 *
 *  - loads `client.js` through a fake `window.__ModuleLoader__` and a minimal
 *    React/DOM shim, then applies it to a fake Cordis context and asserts what
 *    it registers;
 *  - renders the Dashboard and the sidebar entry through a tiny element
 *    renderer, so a typo in the view fails here instead of blanking a slot;
 *  - loads `index.js` with the DSH protocol package stubbed, and checks that the
 *    Host descriptor and the Client contribution agree field by field. A silent
 *    mismatch there would break the RPC with no error anywhere else.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

// `apply` writes the plugin's own diagnostics; keep them off the live files,
// which a human reads to tell which Host generation is running.
process.env.DSH_TOKEN_USAGE_DIAG_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desktop-token-usage-diag-'))

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)

// ── minimal React + DOM ─────────────────────────────────────────────────────

let hooks = []
let hookIndex = 0

class Component {
  constructor(props) {
    this.props = props ?? {}
  }
}

const React = {
  Component,
  Fragment: Symbol('Fragment'),
  createElement(type, props, ...children) {
    return { type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }
  },
  useState(initial) {
    const slot = hookIndex
    hookIndex += 1
    if (hooks[slot] === undefined) hooks[slot] = typeof initial === 'function' ? initial() : initial
    return [hooks[slot], (next) => { hooks[slot] = next }]
  },
  useEffect() {},
  // There is no commit phase here, so effects never run — but a component that
  // reads `ref.current` still needs the object to exist.
  useRef(initial) {
    const slot = hookIndex
    hookIndex += 1
    if (hooks[slot] === undefined) hooks[slot] = { current: initial }
    return hooks[slot]
  },
  useSyncExternalStore(_subscribe, getSnapshot) {
    return getSnapshot()
  },
}

function createElement(tag) {
  return {
    dataset: {},
    textContent: '',
    children: [],
    appendChild(child) {
      this.children.push(child)
      child.parent = this
    },
    remove() {
      if (!this.parent) return
      this.parent.children = this.parent.children.filter((child) => child !== this)
    },
  }
}

const document = { head: createElement('head'), createElement }

/** Render an element tree by invoking components, as React would. */
function render(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(render).filter((child) => child !== null)
  if (typeof node === 'function') {
    hooks = []
    hookIndex = 0
    return render(node({}))
  }
  if (typeof node !== 'object') return node
  if (node.type === React.Fragment) return render(node.props.children)
  if (typeof node.type === 'function') {
    hooks = []
    hookIndex = 0
    const isClass = node.type.prototype instanceof Component || typeof node.type.prototype?.render === 'function'
    if (!isClass) return render(node.type(node.props))
    const instance = new node.type(node.props)
    instance.props = node.props
    instance.state = instance.state ?? {}
    try {
      return render(instance.render())
    } catch (error) {
      // Route a child failure to the boundary the way React does.
      const derive = node.type.getDerivedStateFromError
      if (typeof derive !== 'function') throw error
      instance.state = { ...instance.state, ...derive(error) }
      if (typeof instance.componentDidCatch === 'function') instance.componentDidCatch(error, {})
      return render(instance.render())
    }
  }
  return { tag: node.type, props: node.props, children: render(node.props.children) }
}

/** Flatten a rendered tree into `[tag, text]` pairs for assertions. */
function collect(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out)
    return out
  }
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  collect(node.children, out)
  return out
}

// ── driving components directly ─────────────────────────────────────────────

/** Walk an element tree (props — not rendered nodes) for a predicate. */
function findElement(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate)
      if (hit) return hit
    }
    return null
  }
  // Elements carry .type, rendered nodes carry .tag — both carry .props.
  if (node.props !== undefined && predicate(node)) return node
  if (node.props) {
    // Sections carry their switch in the "extra" prop, not in children.
    for (const value of Object.values(node.props)) {
      const hit = findElement(value, predicate)
      if (hit) return hit
    }
  }
  // Rendered nodes keep the expanded subtree in .children (the props copy is
  // the pre-expansion element tree, where ChipGroup is still folded).
  if (node.children !== undefined) return findElement(node.children, predicate)
  return null
}

/** The DashboardBody element behind the registered main slot. */
function bodyElementOf(record) {
  const main = record.slots.find((item) => item.options?.name === 'main')
  const dash = main.component(main.options.inject())
  return dash.props.children
}

/** The TrendSection element inside that body (identified by its three props). */
function trendElementOf(record) {
  const body = bodyElementOf(record)
  hooks = []
  hookIndex = 0
  return findElement(
    body.type(body.props),
    (el) => typeof el.type === 'function' && el.props?.days && el.props?.groups && el.props?.groupBy !== undefined,
  )
}

/** The Heatmap element inside the dashboard body. */
function heatmapElementOf(record) {
  const body = bodyElementOf(record)
  hooks = []
  hookIndex = 0
  return findElement(
    body.type(body.props),
    (el) => typeof el.type === 'function' && el.props?.heatmap !== undefined,
  )
}

/** Fire a handler on the element tree, then replay the component with the hook
 *  state it just set — the fake React keeps hooks only across back-to-back
 *  invocations of the same component, which is exactly one re-render. */
function driveComponent(element, label, pick, handler) {
  hooks = []
  hookIndex = 0
  const first = element.type(element.props)
  const target = pick(first)
  if (!target) throw new Error(`drive target not found: ${label}`)
  const fire = (handler && target.props[handler]) || target.props.onClick || target.props.onMouseEnter
  fire()
  hookIndex = 0
  return element.type(element.props)
}

const pickChip = (groupLabel, itemLabel) => (tree) => {
  // In an element tree the switch is an unexpanded ChipGroup element (its
  // "label" prop names it); ChipGroup owns no hooks, so expand it directly.
  const group = findElement(tree, (el) => typeof el.type === 'function' && el.props?.label === groupLabel)
  if (!group) return null
  return findElement(
    group.type(group.props),
    (el) => el.props?.className === 'dtu-chip' && el.props?.children === itemLabel,
  )
}

const pickColumn = (day) => (tree) =>
  findElement(tree, (el) => el.props?.className === 'dtu-col' && el.props?.['data-day'] === day)

/** A calendar day cell, found the way `pickColumn` finds a bar. */
const pickDay = (day) => (tree) =>
  findElement(tree, (el) => el.props?.className === 'dtu-cell' && el.props?.['data-day'] === day)

// ── loading the Client half ─────────────────────────────────────────────────

function loadClient(options = {}) {
  const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  const required = []
  let registration
  const sandbox = {
    window: { __ModuleLoader__: { load: (value) => { registration = value } } },
    document,
    console,
    // The page has no `navigator` here unless a test asks for one: the plugin
    // must survive its absence, and the browser fallback is one of the paths
    // worth testing on its own.
    navigator: options.navigator,
    // The page's timers: the plugin only arms one quiet refresh.
    setInterval: () => 1,
    clearInterval: () => {},
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(registration, 'client.js must register a module factory')
  const plugin = registration.factory((name) => {
    required.push(name)
    if (name === 'react') return React
    throw new Error(`client.js required an unexpected module: ${name}`)
  })
  return { registration, plugin, required }
}

/**
 * A stand-in for the DSH locale service. It mirrors the parts the plugin uses —
 * a readable snapshot, a subscription, the language catalog and the dictionary
 * registry — and rejects a duplicate registration the way the real one does, so
 * a double-registering plugin fails here instead of in the app.
 */
function localeService(record, active = 'zh') {
  const listeners = new Set()
  const catalog = new Set(['zh', 'en'])
  // How many times the plugin took the service and let it go: mounting it once is
  // the difference between following the shell and following a stale snapshot.
  const stats = { subscribes: 0, unsubscribes: 0 }
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  return {
    stats,
    getLocale: () => ({ active, locales: [...catalog], revision: record.languages.length + record.dictionaries.length }),
    subscribe: (listener) => {
      stats.subscribes += 1
      listeners.add(listener)
      return () => {
        stats.unsubscribes += 1
        listeners.delete(listener)
      }
    },
    setActive: (id) => {
      active = id
      notify()
      return active
    },
    addLanguage: (pack) => {
      if (catalog.has(pack.id)) throw new Error(`locale "${pack.id}" is already registered`)
      catalog.add(pack.id)
      record.languages.push(pack)
      notify()
      return () => {
        catalog.delete(pack.id)
        record.languages = record.languages.filter((entry) => entry !== pack)
      }
    },
    register: (ns, localeOrDicts, dict) => {
      const pairs = typeof localeOrDicts === 'string' ? [[localeOrDicts, dict]] : Object.entries(localeOrDicts)
      for (const [id, entries] of pairs) {
        if (record.dictionaries.some((entry) => entry.ns === ns && entry.id === id)) {
          throw new Error(`locale namespace "${ns}" already has locale "${id}"`)
        }
        record.dictionaries.push({ ns, id, entries })
      }
      notify()
      return () => {}
    },
  }
}

/** A fake Cordis context recording everything the plugin registers. */
function fakeContext(options = {}) {
  const record = { slots: [], effects: [], mounted: [], injected: [], saved: [], languages: [], dictionaries: [] }
  // `locale: null` is a Host without the service at all.
  const locale = options.locale === null ? null : localeService(record, options.active ?? 'zh')
  record.locale = locale
  // `deferLocale` holds the locale callback back, which is how the shell behaves
  // when this half mounts first.
  const pending = []
  record.releaseLocale = () => {
    for (const run of pending.splice(0)) run()
  }
  // A Remote resolves to its `{ ok, value }` envelope, never to the bare payload.
  const namespace = {
    summary: options.summary ?? (async (filter) => ({ ok: true, value: summaryPayload(filter) })),
    config: options.config ?? (async () => ({ ok: true, value: { hours: 6, days: 7, writable: true } })),
    setConfig:
      options.setConfig ??
      (async (patch) => {
        record.saved.push(patch)
        return { ok: true, value: { ...patch, writable: true } }
      }),
  }
  const remote = {
    $mount: async (contribution) => {
      record.mounted.push(contribution)
      return () => {}
    },
  }
  const make = (extra = {}) => ({
    remote,
    get: () => ({ selectPanel: () => {} }),
    inject: (deps, callback) => {
      record.injected.push(deps)
      const scoped = () => callback(make({ remote: { ...remote, dshUsage: namespace }, locale }))
      if (options.deferLocale && deps.includes('locale')) {
        pending.push(scoped)
        return
      }
      scoped()
    },
    effect: (fn, label) => {
      const cleanup = fn()
      record.effects.push({ label, cleanup })
    },
    slots: {
      inject: (owner, callback) => {
        const disposable = callback()
        record.slots.push({ owner, disposable })
      },
      register: (options, component) => {
        record.slots.push({ options, component })
        return () => {}
      },
    },
    ...extra,
  })
  return { ctx: make(), record }
}

/** One card row, shaped exactly as `cardRollup` in the Host half emits it. */
function cardBlock(id, label, buckets, cacheHitRate, turns) {
  return {
    id,
    label,
    buckets,
    totalTokens: buckets[0] + buckets[1] + buckets[2] + buckets[3],
    inputTokens: buckets[0] + buckets[2],
    outputTokens: buckets[1],
    cacheHitRate,
    turns,
    requests: turns,
  }
}

/** The local date `daysAgo` back, in the key the Host ships. */
function dayKeyAgo(daysAgo) {
  const date = new Date(Date.now() - daysAgo * 86_400_000)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function summaryPayload() {
  return {
    version: 2,
    generatedAt: Date.now(),
    elapsedMs: 1,
    filter: { sinceMs: null, untilMs: null, sources: null },
    coverage: { files: 2, skipped: 0, firstTime: 1, lastTime: 2, surfaces: { client: 2, cli: 0, subagent: 0, none: 0 } },
    totals: {
      buckets: [1000, 200, 4000, 0, 50],
      totalTokens: 5200,
      inputTokens: 5000,
      cacheHitRate: 0.8,
      sessions: 2,
      turns: 7,
      requests: 9,
      activeDays: 3,
      topModel: 'p/a',
    },
    days: [
      {
        day: '2026-09-25',
        buckets: [500, 100, 2000, 0, 25],
        turns: 3,
        requests: 4,
        byModel: { 'p/a': [500, 100, 2000, 0, 25] },
        byGroup: {
          model: { a: [500, 100, 2000, 0, 25] },
          provider: { p: [500, 100, 2000, 0, 25] },
        },
      },
      {
        day: '2026-09-26',
        buckets: [500, 100, 2000, 0, 25],
        turns: 4,
        requests: 5,
        byModel: { 'p/a': [300, 60, 1000, 0, 15], 'q/b': [200, 40, 1000, 0, 10] },
        byGroup: {
          model: { a: [300, 60, 1000, 0, 15], b: [200, 40, 1000, 0, 10] },
          provider: { p: [300, 60, 1000, 0, 15], q: [200, 40, 1000, 0, 10] },
        },
      },
    ],
    models: [
      { route: 'p/a', provider: 'p', model: 'a', buckets: [800, 160, 3000, 0, 40], totalTokens: 3960 },
      { route: 'q/b', provider: 'q', model: 'b', buckets: [200, 40, 1000, 0, 10], totalTokens: 1240 },
    ],
    groups: {
      model: [
        { key: 'a', buckets: [800, 160, 3000, 0, 40], totalTokens: 3960 },
        { key: 'b', buckets: [200, 40, 1000, 0, 10], totalTokens: 1240 },
      ],
      provider: [
        { key: 'p', buckets: [800, 160, 3000, 0, 40], totalTokens: 3960 },
        { key: 'q', buckets: [200, 40, 1000, 0, 10], totalTokens: 1240 },
      ],
    },
    card: {
      hours: 6,
      days: 7,
      blocks: [
        cardBlock('hours', '近 6 小时', [400, 80, 1600, 0, 20], 0.8, 2),
        cardBlock('days', '近 7 天', [1000, 200, 4000, 0, 50], 0.8, 7),
      ],
      all: null,
    },
    heatmap: {
      weeks: 3,
      // Anchored to today: this calendar's window is built from `Date.now()`,
      // so a fixed date would quietly fall out of it as the clock moves on.
      days: [
        { day: dayKeyAgo(2), tokens: 0, turns: 2, requests: 2 },
        { day: dayKeyAgo(1), tokens: 5000, turns: 3, requests: 4 },
        { day: dayKeyAgo(0), tokens: 1_250_000, turns: 4, requests: 5 },
      ],
    },
  }
}

// ── tests ───────────────────────────────────────────────────────────────────

/** Values built inside the `vm` realm need normalizing before strict compares. */
const plain = (value) => JSON.parse(JSON.stringify(value))

test('the Client half requires only React and registers both slots', async () => {
  const { plugin, required } = loadClient()
  assert.deepEqual(required, ['react'], 'the module table offers React; nothing else may be required')
  assert.deepEqual(plain(plugin.inject), ['slots', 'remote'])

  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  // The Remote namespace arrives one microtask after `$mount` resolves.
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.deepEqual(
    plain(record.injected),
    [['locale'], ['layout'], ['remote:dshUsage'], ['remote.dshUsage']],
    'the locale service, the layout service and both Remote namespace keys (0.4 colon, legacy dot) must all be awaited',
  )
  assert.equal(record.mounted.length, 1)

  const registrations = record.slots.filter((entry) => entry.options)
  const main = registrations.find((entry) => entry.options.name === 'main')
  const footer = registrations.find((entry) => entry.options.name === 'sidebar.footer.action')
  const config = registrations.find((entry) => entry.options.name === 'plugins.bundle.config')
  assert.ok(main, 'a main panel must be registered')
  assert.ok(footer, 'a sidebar footer entry must be registered')
  assert.ok(config, 'the plugin must draw its own configuration card')
  assert.equal(main.options.key, 'dsh-desktop-token-usage')
  assert.equal(footer.options.id, 'dsh-desktop-token-usage')
  assert.equal(config.options.key, 'dsh-desktop-token-usage', 'the card is keyed by the bundle package name')
  assert.equal(typeof main.component, 'function')
  assert.equal(typeof footer.component, 'function')
  assert.equal(typeof config.component, 'function')

  // The seat is one horizontal row shared with other plugins, and every plugin in
  // it declares width:100%. The card therefore turns the seat into a column,
  // addressing it through its own class suffix plus :has() so nothing depends on
  // DSH's hashed class names and no ancestor is ever touched. Wrapping is not the
  // fix: on a column seat flex-wrap would lay the card out beside its neighbour.
  // The direct-child form is the fallback for a shell that stops inserting the
  // display:contents slot wrapper the seat has today.
  const styles = document.head.children[0].textContent
  assert.ok(
    styles.includes('[class*="_footerActions"]:has(.dtu-footCard)'),
    'the entry must turn the seat into a column, matching it by class suffix',
  )
  assert.ok(
    styles.includes(':has(> .dtu-footCard){flex-direction:column}'),
    'and it must still work if the shell stops wrapping the slot',
  )
  assert.ok(
    !/\.dtu-footCard\)\{flex-wrap/.test(styles) && !/:has\(\.dtu-footCard\)\{flex-wrap/.test(styles),
    'flex-wrap is the wrong tool: on a column seat it wraps into extra columns',
  )
  assert.ok(styles.includes('flex:1 1 100%'), 'the card must claim the full line it moved onto')

  // Styles are owned by the fiber and removed on unload.
  assert.equal(document.head.children.length, 1)
  assert.equal(document.head.children[0].dataset.plugin, 'dsh-desktop-token-usage')
  assert.ok(
    record.effects.some((effect) => effect.label.includes('refresh timer')),
    'the plugin must arm its quiet refresh so hour windows stay current',
  )
  for (const effect of record.effects) if (typeof effect.cleanup === 'function') effect.cleanup()
  assert.equal(document.head.children.length, 0, 'disposal must remove the injected styles')
})

test('the sidebar entry and the dashboard render without a browser', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)

  const entry = record.slots.find((item) => item.options?.name === 'sidebar.footer.action')
  // Await the initial load the apply pass kicked off.
  await new Promise((resolve) => setTimeout(resolve, 0))

  const wide = collect(render({ type: entry.component, props: { ...entry.options.inject(), wide: true } })).join(' ')
  assert.match(wide, /Token 用量/)
  // Every configured window is its own row, split into input and output.
  assert.match(wide, /近 6 小时/)
  assert.match(wide, /近 7 天/)
  assert.match(wide, /输入 2,000 · 输出 80/, `expected the hour window's split, got: ${wide}`)
  assert.match(wide, /输入 5,000 · 输出 200/, `expected the day window's split, got: ${wide}`)
  assert.match(wide, /缓存命中 80%/)

  const rail = render({ type: entry.component, props: { ...entry.options.inject(), wide: false } })
  assert.equal(rail.tag, 'button')
  assert.match(rail.props['aria-label'], /Token 用量/)

  const main = record.slots.find((item) => item.options?.name === 'main')
  const tree = render({ type: main.component, props: main.options.inject() })
  const body = collect(tree).join(' ')
  for (const expected of [
    'Token 用量',
    'Tokens 用量',
    '完成轮次',
    '请求数量',
    '活跃天数',
    '平均缓存命中率',
    '缓存命中 / (缓存命中 + 未命中)',
    '最常用模型',
    '活跃热力图',
    '按天 Token 趋势',
    '用量拆分',
    '未联网',
  ]) {
    assert.ok(body.includes(expected), `the dashboard must render "${expected}"`)
  }
  // The source tabs must stay honest about what is derivable offline.
  assert.ok(body.includes('桌面·网页') && body.includes('命令行·机器人'), 'expected the derived source tabs')

  // The trend legend is scoped: it keys the stacked colours and the hit-rate line.
  // A whole-page match would be satisfied by the stat card's 缓存命中率 instead.
  const legendNodes = []
  const collectLegends = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectLegends)
    if (node.props?.className === 'dtu-legend') legendNodes.push(node)
    collectLegends(node.children)
  }
  collectLegends(tree)
  const trendLegend = legendNodes.find((node) => collect(node).includes('其他'))
  assert.ok(trendLegend, 'the trend section must carry its own legend')
  const legendTexts = collect(trendLegend)
  for (const entry of summaryPayload().groups.model.slice(0, 5)) {
    assert.ok(legendTexts.includes(entry.key), `the legend must name the Top5 key ${entry.key}`)
  }
  assert.ok(legendTexts.includes('缓存命中率'), 'the daily-total key was replaced by a hit-rate key')
  const legendClasses = []
  const collectLegendClasses = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectLegendClasses)
    if (typeof node.props?.className === 'string') legendClasses.push(node.props.className)
    collectLegendClasses(node.children)
  }
  collectLegendClasses(trendLegend)
  assert.ok(legendClasses.includes('dtu-lineKey'), 'the hit-rate key draws as a line swatch')
  assert.ok(legendClasses.filter((name) => name === 'dtu-dot').length >= 3, 'the colour keys draw as dots')

  // The configured windows are wall-clock figures the Host builds without the
  // source filter, so they get their own section instead of a filter-following card.
  assert.ok(body.includes('配置窗口'), 'the dashboard must carry the configured windows')
  assert.ok(body.includes('近 6 小时') && body.includes('近 7 天'), 'both configured windows must be named')
  assert.ok(body.includes('2,080'), `expected the hour window's total, got: ${body.slice(0, 500)}`)
  assert.ok(
    body.includes('输入 2,000 · 输出 80 · 缓存命中 80% · 2 轮'),
    'each window must show its own split, not the filtered totals',
  )
  assert.ok(body.includes('不随上方来源筛选变化'), 'the section must not claim to follow the filter')
})

test('the dashboard carries its palette on the root and ships three light/dark sets', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const main = record.slots.find((item) => item.options?.name === 'main')
  const tree = render({ type: main.component, props: main.options.inject() })
  const roots = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props?.className === 'dtu-root') roots.push(node)
    walk(node.children)
  }
  walk(tree)
  assert.equal(roots.length, 1)
  assert.equal(roots[0].props['data-dtu-palette'], 'primer', 'the default palette is primer')

  const styles = document.head.children[0].textContent
  for (const palette of ['cvd', 'muted']) {
    assert.ok(styles.includes('[data-dtu-palette="' + palette + '"]'), palette + ' must have a variable block')
  }
  // The switch is the shell's own marker, not the OS preference: DSH sets
  // body[data-ds-dark-theme] when it is dark and leaves the body bare in light
  // mode, so both directions have to be pinned or one of them stays wrong.
  assert.ok(
    styles.includes('body[data-ds-dark-theme] .dtu-root{color-scheme:dark}'),
    'a dark shell must force the dark half of every light-dark() pair',
  )
  assert.ok(
    styles.includes('body:not([data-ds-dark-theme]) .dtu-root{color-scheme:light}'),
    'a light shell must stay light even when the OS is dark',
  )
  assert.ok(
    !/@media\s*\(prefers-color-scheme/.test(styles),
    'the OS media query is no longer the switch (the stylesheet comment may still name it)',
  )
  assert.ok(styles.includes('light-dark('), 'each colour carries both halves in one place')
  assert.ok(styles.includes('--dtu-s1:light-dark(#0072b2,#58a6ff)'), 'the cvd series colour picks per theme')
  assert.ok(styles.includes('--dtu-other:'), 'the folded bucket keeps its own grey')
})

test('with both windows off the dashboard falls back to the all-time rollup', async () => {
  const { plugin } = loadClient()
  const payload = summaryPayload()
  payload.card = {
    hours: 0,
    days: 0,
    blocks: [],
    all: cardBlock('all', '累计', [1000, 200, 4000, 0, 50], 0.9, 7),
  }
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: payload }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const main = record.slots.find((item) => item.options?.name === 'main')
  const body = collect(render({ type: main.component, props: main.options.inject() })).join(' ')
  assert.ok(body.includes('配置窗口'), 'the section stays, labelled with the all-time block')
  assert.ok(
    body.includes('输入 5,000 · 输出 200 · 缓存命中 90% · 7 轮'),
    `expected the all-time split, got: ${body.slice(0, 500)}`,
  )
  assert.ok(!body.includes('近 6 小时'), 'a disabled window must not be listed')
})

test('a Host older than this Client still fills the dashboard and the calendar', async () => {
  const { plugin } = loadClient()
  // The upgrade state that actually happened: a current Client half talking to a
  // Host module generation that predates `card`. The dashboard must still render,
  // and the calendar must fall back to the range's days rather than an empty year.
  const payload = summaryPayload()
  delete payload.card
  delete payload.totals.inputTokens
  delete payload.heatmap
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: payload }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const main = record.slots.find((item) => item.options?.name === 'main')
  const panel = collect(render({ type: main.component, props: main.options.inject() })).join(' ')
  assert.ok(!panel.includes('读取失败'), 'a missing `card` is not a failed read')
  assert.match(panel, /当前筛选共 2 天有活动/, `expected a filled calendar, got: ${panel.slice(0, 200)}`)
})

test('a failed Remote result shows its message instead of blanking the panel', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext({
    summary: async () => ({ ok: false, error: { code: 'gateway/service-unavailable', message: 'active Service "dshTokenUsage" is unavailable' } }),
  })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const main = record.slots.find((item) => item.options?.name === 'main')
  const text = collect(render({ type: main.component, props: main.options.inject() })).join(' ')
  assert.match(text, /读取失败/)
  assert.match(text, /is unavailable/)
})

test('a malformed payload shows an error instead of a blank panel', async () => {
  const { plugin } = loadClient()
  // A Host that answers with a shape the view cannot walk must not blank the seat.
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: { ...summaryPayload(), days: null } }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const main = record.slots.find((item) => item.options?.name === 'main')
  const text = collect(render({ type: main.component, props: main.options.inject() })).join(' ')
  assert.match(text, /渲染失败/, `expected a visible failure, got: ${text}`)
  assert.ok(text.trim().length > 0, 'the panel must never render nothing')
})

test('the configuration card renders the windows and saves them to the Host', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const slot = record.slots.find((item) => item.options?.name === 'plugins.bundle.config')
  const tree = render({ type: slot.component, props: { entryKey: 'dsh-desktop-token-usage', view: 'page' } })
  const text = collect(tree).join(' ')
  assert.match(text, /看板「配置窗口」的时间跨度/)
  assert.match(text, /当前：近 6 小时 \+ 近 7 天/)
  assert.match(text, /不随看板上方的来源筛选变化/, 'the form must say the windows ignore the filter')

  const find = (node, match) => {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = find(child, match)
        if (hit) return hit
      }
      return null
    }
    if (match(node)) return node
    return find(node.children, match)
  }
  const inputs = []
  const selects = []
  const walkInputs = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walkInputs)
    if (node.tag === 'input') inputs.push(node)
    if (node.tag === 'select') selects.push(node)
    walkInputs(node.children)
  }
  walkInputs(tree)
  assert.equal(inputs.length, 2, 'one number field per window')
  assert.deepEqual(inputs.map((input) => input.props.value), [6, 7])
  assert.deepEqual(inputs.map((input) => input.props.max), [23, 30])
  assert.equal(inputs[0].props.disabled, false)
  assert.equal(selects.length, 2, 'one enum field per new option')
  assert.deepEqual(selects.map((select) => select.props.value), ['both', 'primer'])
  assert.ok(
    selects.every((select) => String(select.props.className).includes('dtu-select')),
    'both selects must carry the wide-select class or the labels get clipped',
  )
  // A select clips its closed label, and German and French name the grouping in
  // 38-41 characters: the rule has to size the control to its own options, with a
  // floor so a short language does not shrink it.
  assert.ok(
    document.head.children[0].textContent.includes(
      '.dtu-select{width:auto;min-width:190px;max-width:100%;text-align:left}',
    ),
    'the select must size to its options, with a floor for short labels',
  )

  const button = find(tree, (node) => node.tag === 'button' && node.props.className === 'dtu-save')
  assert.ok(button, 'the card must have a save control')
  button.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(
    plain(record.saved),
    [{ hours: 6, days: 7, groupBy: 'both', palette: 'primer' }],
    'save must send both windows and both enum options',
  )
})

test('without a Host config editor the card is read-only and says so', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext({
    config: async () => ({ ok: true, value: { hours: 0, days: 0, writable: false } }),
  })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const slot = record.slots.find((item) => item.options?.name === 'plugins.bundle.config')
  const tree = render({ type: slot.component, props: { entryKey: 'dsh-desktop-token-usage', view: 'page' } })
  const text = collect(tree).join(' ')
  assert.match(text, /当前：累计/, 'both windows off reads as the cumulative view')
  assert.match(text, /没有提供配置编辑器/)

  const inputs = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.tag === 'input') inputs.push(node)
    walk(node.children)
  }
  walk(tree)
  assert.ok(inputs.every((input) => input.props.disabled === true), 'fields must be disabled')
})

test('the breakdown offers its own chip and the last stat card speaks its language', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const main = record.slots.find((item) => item.options?.name === 'main')

  const tree = render({ type: main.component, props: main.options.inject() })
  const text = collect(tree).join(' ')
  assert.match(text, /用量拆分/)
  assert.match(text, /最常用模型/, 'by default the card speaks of models')

  const labels = []
  const rowNames = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props?.className === 'dtu-chip') labels.push(collect(node).join(''))
    if (node.props?.className === 'dtu-rowName') rowNames.push(collect(node).join(''))
    walk(node.children)
  }
  walk(tree)
  // Reverse of the fold: with two groups there is nothing to collapse.
  assert.deepEqual(rowNames, ['a', 'b'], 'two groups need no folding — no 其他 row appears')
  // Scoped: each section carries its own switch, and nothing else does.
  const sectionByTitle = (node, title) => {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = sectionByTitle(child, title)
        if (hit) return hit
      }
      return null
    }
    if (node.props?.className === 'dtu-section' && collect(node).includes(title)) return node
    return sectionByTitle(node.children, title)
  }
  const chipsIn = (section) => {
    const found = []
    const visit = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach(visit)
      if (node.props?.className === 'dtu-chip') found.push(collect(node).join(''))
      visit(node.children)
    }
    visit(section)
    return found
  }
  const breakdownSection = sectionByTitle(tree, '用量拆分')
  assert.ok(breakdownSection, 'the breakdown section must exist')
  assert.ok(chipsIn(breakdownSection).includes('按供应商'), 'the breakdown section must offer the provider switch')
  const trendSection = sectionByTitle(tree, '按天 Token 趋势')
  assert.ok(trendSection, 'the trend section must exist')
  assert.ok(chipsIn(trendSection).includes('按供应商'), 'the trend section carries its own switch')
  assert.equal(
    labels.filter((label) => label === '按供应商').length,
    2,
    'groupBy=both shows exactly one provider switch per section, nowhere else',
  )
})

test('a locked groupBy hides both switches and the breakdown follows the lock', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext({
    config: async () => ({ ok: true, value: { hours: 6, days: 7, groupBy: 'provider', palette: 'primer', writable: true } }),
  })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const main = record.slots.find((item) => item.options?.name === 'main')

  const tree = render({ type: main.component, props: main.options.inject() })
  const text = collect(tree).join(' ')
  assert.match(text, /最常用供应商/, 'the stat card must speak of providers when the mode is locked')
  const rowNames = []
  const labels = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props?.className === 'dtu-rowName') rowNames.push(collect(node).join(''))
    if (node.props?.className === 'dtu-chip') labels.push(collect(node).join(''))
    walk(node.children)
  }
  walk(tree)
  assert.deepEqual(rowNames, ['p', 'q'], 'the locked breakdown must render provider rows, not model rows')
  assert.ok(
    !labels.includes('按模型') && !labels.includes('按供应商'),
    'a locked config hides both switches instead of offering a dead one',
  )
})

test('an older Host without groups still fills the breakdown and stacks named bars', async () => {
  const { plugin } = loadClient()
  // The upgrade state the Host actually ships: route-keyed byModel/models only.
  const payload = summaryPayload()
  delete payload.groups
  for (const day of payload.days) delete day.byGroup
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: payload }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const main = record.slots.find((item) => item.options?.name === 'main')

  const tree = render({ type: main.component, props: main.options.inject() })
  const rowNames = []
  const rowShares = []
  const segments = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props?.className === 'dtu-rowName') rowNames.push(collect(node).join(''))
    if (node.props?.className === 'dtu-rowShare') rowShares.push(collect(node).join(''))
    if (node.props?.className === 'dtu-seg') segments.push(node)
    walk(node.children)
  }
  walk(tree)
  assert.deepEqual(rowNames, ['a', 'b'], 'the model rows must be rebuilt locally, not left empty')
  assert.deepEqual(rowShares, ['76.2%', '23.8%'], 'each rebuilt row carries its share of the range')
  const named = segments.filter((segment) => segment.props.style?.background !== 'var(--dtu-other)')
  assert.ok(segments.length > 0, 'the trend must still draw its stacked bars')
  assert.ok(
    named.length > 0,
    'bars must keep a real series colour — folding everything into 其他 is the failure mode',
  )
})

test('the trend chip re-keys the stack and legend to providers', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const driven = driveComponent(trendElementOf(record), '统计口径/按供应商', pickChip('统计口径', '按供应商'))
  const tree = render(driven)

  const legendNodes = []
  const collectLegends = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectLegends)
    if (node.props?.className === 'dtu-legend') legendNodes.push(node)
    collectLegends(node.children)
  }
  collectLegends(tree)
  const legend = legendNodes.find((node) => collect(node).includes('其他'))
  assert.ok(legend, 'the trend must still carry its legend after the switch')
  const legendTexts = collect(legend)
  assert.ok(legendTexts.includes('p') && legendTexts.includes('q'), 'the legend re-keys to provider ids')
  assert.ok(!legendTexts.includes('a') && !legendTexts.includes('b'), 'model ids must leave the legend')

  const segKeys = []
  const segColors = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props?.className === 'dtu-seg') {
      segKeys.push(String(node.props.key))
      segColors.push(node.props.style?.background)
    }
    walk(node.children)
  }
  walk(tree)
  assert.ok(segKeys.length > 0 && segKeys.every((key) => /^[pq]-/.test(key)), 'every segment is keyed by provider')
  assert.ok(
    segColors.includes('var(--dtu-s1)') && segColors.includes('var(--dtu-s2)'),
    'the two providers take the first two series colours',
  )
})

test('the breakdown chip drives its rows and the stat card', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const driven = driveComponent(bodyElementOf(record), '拆分口径/按供应商', pickChip('拆分口径', '按供应商'))
  const tree = render(driven)
  assert.match(collect(tree).join(' '), /最常用供应商/, 'the stat card follows the driven mode')
  const rowNames = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props?.className === 'dtu-rowName') rowNames.push(collect(node).join(''))
    walk(node.children)
  }
  walk(tree)
  assert.deepEqual(rowNames, ['p', 'q'], 'the rows follow the driven mode')

  // The chip itself reflects the driven state: 按供应商 pressed, 按模型 released.
  const pressed = []
  const group = findElement(tree, (el) => el.props?.['aria-label'] === '拆分口径')
  assert.ok(group, 'the breakdown switch must still render after the drive')
  const collectPressed = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectPressed)
    if (node.props?.className === 'dtu-chip') pressed.push([collect(node).join(''), node.props['aria-pressed']])
    collectPressed(node.children)
  }
  collectPressed(group)
  assert.deepEqual(pressed, [['按模型', false], ['按供应商', true]], 'the chip shows the driven selection')
})

test('beyond five groups the stack folds the tail into 其他', async () => {
  const { plugin } = loadClient()
  const payload = summaryPayload()
  const keys = ['a', 'b', 'c', 'd', 'e', 'f']
  const sizes = [5000, 4000, 3000, 2000, 1000, 500]
  const modelBuckets = Object.fromEntries(keys.map((key, index) => [key, [sizes[index], 0, 0, 0, 0]]))
  payload.groups = {
    model: keys.map((key, index) => ({ key, buckets: [sizes[index], 0, 0, 0, 0], totalTokens: sizes[index] })),
    provider: [{ key: 'p', buckets: [15500, 0, 0, 0, 0], totalTokens: 15500 }],
  }
  payload.days = [
    {
      day: '2026-09-25',
      buckets: [15500, 0, 0, 0, 0],
      turns: 1,
      requests: 1,
      byModel: Object.fromEntries(keys.map((key, index) => [`p/${key}`, [sizes[index], 0, 0, 0, 0]])),
      byGroup: { model: modelBuckets, provider: { p: [15500, 0, 0, 0, 0] } },
    },
  ]
  payload.totals.totalTokens = 15500
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: payload }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const main = record.slots.find((item) => item.options?.name === 'main')

  const tree = render({ type: main.component, props: main.options.inject() })
  // The trend folds its own stack: a grey segment must exist there.
  const segColors = []
  const donutColors = []
  const donutKeys = []
  const rows = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props?.className === 'dtu-seg') segColors.push(node.props.style?.background)
    if (node.tag === 'circle' && node.props.stroke) {
      donutColors.push(node.props.stroke)
      if (node.props.key !== undefined) donutKeys.push(String(node.props.key))
    }
    if (node.props?.className === 'dtu-row') rows.push(node)
    walk(node.children)
  }
  walk(tree)
  assert.ok(segColors.includes('var(--dtu-other)'), 'the trend folds its own 6th group into the grey bucket')
  assert.equal(
    donutColors.filter((color) => color === 'var(--dtu-other)').length,
    1,
    'exactly one grey donut slice — the folded bucket',
  )
  assert.deepEqual(donutKeys, ['a', 'b', 'c', 'd', 'e', '__other__'], 'the ring slices Top5 + 其他')

  const rowInfo = rows.map((row) => {
    let name = null
    let title = null
    let dot = null
    let total = null
    let share = null
    const sub = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach(sub)
      if (node.props?.className === 'dtu-rowName') {
        name = collect(node).join('')
        title = node.props.title
      }
      if (node.props?.className === 'dtu-dot' && dot === null) dot = node.props.style?.background
      if (node.props?.className === 'dtu-rowTotal') total = collect(node).join('')
      if (node.props?.className === 'dtu-rowShare') share = collect(node).join('')
      sub(node.children)
    }
    sub(row)
    return { name, title, dot, total, share }
  })
  assert.deepEqual(
    rowInfo.map((row) => row.name),
    ['a', 'b', 'c', 'd', 'e', '其他'],
    'five named rows plus the folded row — six rows in total',
  )
  assert.ok(
    !rowInfo.some((row) => row.name === 'f'),
    'the folded group keeps neither its own row nor its tokens as a name',
  )
  const foldedRow = rowInfo[5]
  assert.equal(foldedRow.dot, 'var(--dtu-other)', 'the 其他 row paints its dot grey')
  assert.equal(rowInfo.filter((row) => row.dot === 'var(--dtu-other)').length, 1, 'exactly one grey row dot')
  assert.equal(foldedRow.title, 'f', 'the row title names what got folded in')
  assert.equal(foldedRow.total, '500', 'the folded row shows the merged tokens')
  assert.equal(foldedRow.share, '3.2%', 'share = folded tokens / range total (500 / 15500)')

  // (2) the legend's 其他 dot is the grey one.
  const legendNodes = []
  const collectLegends = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectLegends)
    if (node.props?.className === 'dtu-legend') legendNodes.push(node)
    collectLegends(node.children)
  }
  collectLegends(tree)
  const legend = legendNodes.find((node) => collect(node).includes('其他'))
  assert.ok(legend, 'the legend must carry the folded key')
  let legendGrey = false
  const scanLegend = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(scanLegend)
    if (node.props?.className === 'dtu-dot' && node.props.style?.background === 'var(--dtu-other)') legendGrey = true
    scanLegend(node.children)
  }
  scanLegend(legend)
  assert.ok(legendGrey, 'the legend draws 其他 with the grey dot')

  // (3) the tooltip spells the folded row and its value.
  const driven = driveComponent(trendElementOf(record), 'column 2026-09-25', pickColumn('2026-09-25'))
  const hoverTree = render(driven)
  const tips = []
  const findTips = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(findTips)
    if (node.props?.className === 'dtu-tip') tips.push(node)
    findTips(node.children)
  }
  findTips(hoverTree)
  assert.equal(tips.length, 1, 'hovering the day must show its detail tooltip')
  const tipTexts = collect(tips[0])
  assert.ok(tipTexts.includes('其他'), 'the detail rows must name the folded bucket')
  assert.ok(tipTexts.includes('500'), 'and show the folded value')
})

test('the rendered hit rate matches the Host formula, cache writes included', async () => {
  const { hitRateOf } = await import('../lib/session-usage.js')
  const { plugin } = loadClient()
  const payload = summaryPayload()
  const dayOf = (name, buckets) => ({
    day: name,
    buckets,
    turns: 1,
    requests: 1,
    byModel: { 'p/a': buckets },
    byGroup: { model: { a: buckets }, provider: { p: buckets } },
  })
  const written = [100, 0, 900, 100, 0]
  payload.days = [dayOf('2026-09-21', written), dayOf('2026-09-22', [0, 0, 0, 0, 0])]
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: payload }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  // Hand check: 900 / (900 + 100 uncached + 100 cacheWrite) = 81.818…%.
  const expected = (hitRateOf(written) * 100).toFixed(1) + '%'
  assert.equal(expected, '81.8%')

  const shown = (day) => {
    const driven = driveComponent(trendElementOf(record), `column ${day}`, pickColumn(day))
    const tips = []
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach(walk)
      if (node.props?.className === 'dtu-tip') tips.push(node)
      walk(node.children)
    }
    walk(render(driven))
    assert.equal(tips.length, 1, `expected one tooltip for ${day}`)
    return collect(tips[0])
  }
  const withWrite = shown('2026-09-21')
  // The box reads like the heatmap's: the date alone, then one figure per row.
  assert.equal(withWrite[0], '2026-09-21', 'the title is the date, not "date · tokens"')
  assert.ok(
    withWrite.includes('Tokens') && !withWrite.some((line) => / · .*tokens/.test(line)),
    'the total moved into its own row, and no line glues the date to it',
  )
  assert.ok(withWrite.includes('缓存命中率'), 'the tooltip must carry the rate row')
  // The model name is its own element so it can be ellipsised: as a bare text node
  // a narrow box pushes it onto a second line.
  const classes = []
  const walkClasses = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walkClasses)
    if (typeof node.props?.className === 'string') classes.push(node.props.className)
    walkClasses(node.children)
  }
  walkClasses(render(driveComponent(trendElementOf(record), 'column 2026-09-21', pickColumn('2026-09-21'))))
  assert.ok(classes.includes('dtu-tipKey'), 'each model row labels its name in its own nowrap element')
  assert.ok(withWrite.includes(expected), `the rendered rate must equal the Host hitRateOf, got: ${withWrite.join(' ')}`)
  const empty = shown('2026-09-22')
  assert.ok(empty.includes('—'), 'a day with no prompt tokens renders an em dash, not a fake 0%')
})

test('the legacy rebuild matches Host split and ranking semantics', async () => {
  const { plugin } = loadClient()
  const payload = summaryPayload()
  delete payload.groups
  const pShared = [100, 0, 0, 0, 0]
  const qShared = [200, 0, 0, 0, 0]
  const pSolo = [150, 0, 0, 0, 0]
  const stray = [150, 0, 0, 0, 0]
  payload.models = [
    { route: 'p/shared', provider: 'p', model: 'shared', buckets: pShared, totalTokens: 100 },
    { route: 'q/shared', provider: 'q', model: 'shared', buckets: qShared, totalTokens: 200 },
    { route: 'p/solo', provider: 'p', model: 'solo', buckets: pSolo, totalTokens: 150 },
    { route: 'unknown', provider: 'unknown', model: 'unknown', buckets: stray, totalTokens: 150 },
  ]
  payload.days = [
    {
      day: '2026-09-25',
      buckets: [600, 0, 0, 0, 0],
      turns: 4,
      requests: 4,
      byModel: { 'p/shared': pShared, 'q/shared': qShared, 'p/solo': pSolo, unknown: stray },
    },
  ]
  payload.totals.totalTokens = 600
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: payload }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const rowsOf = (tree) => {
    const names = []
    const shares = []
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach(walk)
      if (node.props?.className === 'dtu-rowName') names.push(collect(node).join(''))
      if (node.props?.className === 'dtu-rowShare') shares.push(collect(node).join(''))
      walk(node.children)
    }
    walk(tree)
    return { names, shares }
  }

  const main = record.slots.find((item) => item.options?.name === 'main')
  const model = rowsOf(render({ type: main.component, props: main.options.inject() }))
  assert.deepEqual(
    model.names,
    ['shared', 'solo', 'unknown'],
    'same-named models merge across providers; a slashless route becomes its own key',
  )
  assert.deepEqual(model.shares, ['50%', '25%', '25%'], 'the 150/150 tie breaks by key asc: solo before unknown')

  const drivenTree = render(
    driveComponent(bodyElementOf(record), '拆分口径/按供应商', pickChip('拆分口径', '按供应商')),
  )
  const provider = rowsOf(drivenTree)
  assert.deepEqual(provider.names, ['p', 'q', 'unknown'], 'providers rank by their own rebuilt totals')
  assert.deepEqual(provider.shares, ['41.7%', '33.3%', '25%'], '250/200/150 of 600')
  assert.match(collect(drivenTree).join(' '), /最常用供应商/, 'the driven card names the top provider')
})

test('the legacy rebuild keeps one row for a model its providers spell differently', async () => {
  const { plugin } = loadClient()
  const payload = summaryPayload()
  delete payload.groups
  // The live pair, verbatim: the same model, one provider reporting a bare id
  // and the other reporting a vendor-qualified one.
  const bare = [100, 0, 0, 0, 0]
  const vendored = [200, 0, 0, 0, 0]
  payload.models = [
    { route: 'opencode-go/deepseek-v4.1-flash', provider: 'opencode-go', model: 'deepseek-v4.1-flash', buckets: bare, totalTokens: 100 },
    {
      route: 'commandcode/deepseek/deepseek-v4.1-flash',
      provider: 'commandcode',
      model: 'deepseek/deepseek-v4.1-flash',
      buckets: vendored,
      totalTokens: 200,
    },
  ]
  payload.days = [
    {
      day: '2026-09-25',
      buckets: [300, 0, 0, 0, 0],
      turns: 2,
      requests: 2,
      byModel: { 'opencode-go/deepseek-v4.1-flash': bare, 'commandcode/deepseek/deepseek-v4.1-flash': vendored },
    },
  ]
  payload.totals.totalTokens = 300
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: payload }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const rowsOf = (tree) => {
    const names = []
    const shares = []
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach(walk)
      if (node.props?.className === 'dtu-rowName') names.push(collect(node).join(''))
      if (node.props?.className === 'dtu-rowShare') shares.push(collect(node).join(''))
      walk(node.children)
    }
    walk(tree)
    return { names, shares }
  }

  const main = record.slots.find((item) => item.options?.name === 'main')
  const model = rowsOf(render({ type: main.component, props: main.options.inject() }))
  assert.deepEqual(model.names, ['deepseek-v4.1-flash'], 'the two spellings are one model row, not two')
  assert.deepEqual(model.shares, ['100%'], 'and that one row carries the tokens of both providers')

  const driven = render(driveComponent(bodyElementOf(record), '拆分口径/按供应商', pickChip('拆分口径', '按供应商')))
  assert.deepEqual(
    rowsOf(driven).names,
    ['commandcode', 'opencode-go'],
    'the by-provider view still tells whoever served the model apart',
  )
})

test('the hit-rate axis handles a flat series and a rateless range', async () => {
  const singleDay = summaryPayload()
  const one = [100, 0, 900, 0, 0]
  singleDay.days = [
    { day: '2026-09-25', buckets: one, turns: 1, requests: 1, byModel: { 'p/a': one }, byGroup: { model: { a: one }, provider: { p: one } } },
  ]
  const flat = await renderTrend(singleDay)
  // one rate: min = max = 90 -> +/-1pp -> 89 / 90 / 91, through the locale's own
  // percentage format (which drops a trailing zero).
  for (const tick of ['89%', '90%', '91%']) {
    assert.ok(flat.texts.includes(tick), `a single rate gets ±1pp of headroom, expected ${tick}`)
  }

  const zero = (name) => ({
    day: name,
    buckets: [0, 0, 0, 0, 0],
    turns: 0,
    requests: 0,
    byModel: {},
    byGroup: { model: {}, provider: {} },
  })
  const rateless = summaryPayload()
  rateless.days = [zero('2026-09-24'), zero('2026-09-25')]
  const empty = await renderTrend(rateless)
  // no rate at all: fall back to the full 0-100 axis
  for (const tick of ['0%', '50%', '100%']) {
    assert.ok(empty.texts.includes(tick), `no rate falls back to 0-100, expected ${tick}`)
  }
})

test('the tooltip hangs off the hovered column instead of centring on it', async () => {
  const { plugin } = loadClient()
  const payload = summaryPayload()
  const day = (name, total) => {
    const buckets = [total, 0, 0, 0, 0]
    return {
      day: name,
      buckets,
      turns: 1,
      requests: 1,
      byModel: { 'p/a': buckets },
      byGroup: { model: { a: buckets }, provider: { p: buckets } },
    }
  }
  payload.days = [
    '2026-09-19',
    '2026-09-20',
    '2026-09-21',
    '2026-09-22',
    '2026-09-23',
    '2026-09-24',
    '2026-09-25',
  ].map((name, index) => day(name, 100 * (index + 1)))
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: payload }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const tip = (columnName) => {
    const driven = driveComponent(trendElementOf(record), `column ${columnName}`, pickColumn(columnName))
    let style = null
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach(walk)
      if (node.props?.className === 'dtu-tip') style = node.props.style
      walk(node.children)
    }
    walk(render(driven))
    return style
  }
  const centreOf = (index) => ((index + 0.5) / 7) * 100
  // Centring the box on the first/last column squeezed a long model name onto a
  // second line, so the box is anchored to the column and grows away from the edge.
  const first = tip('2026-09-19')
  assert.equal(first.left, centreOf(0) + '%', 'the box is anchored on its own column, not clamped')
  assert.equal(first.transform, 'none', 'a column in the left half grows rightwards')
  const last = tip('2026-09-25')
  assert.equal(last.left, centreOf(6) + '%')
  assert.equal(last.transform, 'translateX(-100%)', 'a column in the right half grows leftwards')
  assert.equal(tip('2026-09-21').transform, 'none', 'the left half stays left-anchored')
  assert.equal(tip('2026-09-22').transform, 'translateX(-100%)', 'the flip happens at the half-way column')
})

// ── the trend line ──────────────────────────────────────────────────────────

/** Five days: two empty, a spike, then a dip — hit rates live in 90-95%. */
function trendPayload() {
  const payload = summaryPayload()
  const day = (name, total, cacheRead) => ({
    day: name,
    buckets: [total - cacheRead, 0, cacheRead, 0, 0],
    turns: 1,
    requests: 1,
    byModel: { 'p/a': [total - cacheRead, 0, cacheRead, 0, 0] },
    byGroup: {
      model: { a: [total - cacheRead, 0, cacheRead, 0, 0] },
      provider: { p: [total - cacheRead, 0, cacheRead, 0, 0] },
    },
  })
  payload.days = [
    day('2026-09-21', 0, 0),
    day('2026-09-22', 0, 0),
    day('2026-09-23', 400, 380),
    day('2026-09-24', 1000, 900),
    day('2026-09-25', 200, 190),
  ]
  return payload
}

/** Renders the dashboard and reports the trend section's parts. */
async function renderTrend(payload) {
  const { plugin } = loadClient()
  const summary = payload ? async () => ({ ok: true, value: payload }) : undefined
  const { ctx, record } = fakeContext(summary ? { summary } : {})
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const main = record.slots.find((item) => item.options?.name === 'main')
  const classes = []
  const texts = []
  /** Class-name chains plus the captured nodes the trend assertions lean on. */
  const frames = { dots: [], pathOrder: [] }
  const walk = (node, chain) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach((child) => walk(child, chain))
    const name = typeof node.props?.className === 'string' ? node.props.className : null
    const next = name ? [...chain, ...name.split(' ')] : chain
    if (name) {
      classes.push(name)
      if (name === 'dtu-bars') frames.bars = next
      if (name.split(' ').includes('dtu-hitDot')) {
        frames.dots.push({ empty: name.includes('dtu-hitDotEmpty'), boxShadow: node.props.style?.boxShadow })
      }
      if (name === 'dtu-axisHit') {
        frames.rateLabels = []
        const sweep = (child) => {
          if (child === null || child === undefined || typeof child !== 'object') return
          if (Array.isArray(child)) return child.forEach(sweep)
          if (child.tag === 'span') frames.rateLabels.push({ text: String(child.children), top: child.props.style?.top })
          sweep(child.children)
        }
        sweep(node)
      }
    }
    // Two paths live under .dtu-hitPlot now — the halo and the line it lifts —
    // so the hit colour is what picks the curve out; the sidebar icons carry
    // paths of their own, so the frame is what identifies this overlay.
    if (node.tag === 'path' && next.includes('dtu-hitPlot')) {
      frames.pathOrder.push(node.props.stroke)
      if (node.props.stroke === 'var(--dtu-hit)') {
        frames.curve = next
        frames.curveD = node.props.d
        frames.curveProps = node.props
      } else if (node.props.stroke === 'var(--dsw-alias-bg-layer-1)') {
        frames.halo = next
        frames.haloD = node.props.d
        frames.haloProps = node.props
      }
    }
    if (typeof node.children === 'string' || typeof node.children === 'number') texts.push(String(node.children))
    walk(node.children, next)
  }
  walk(render({ type: main.component, props: main.options.inject() }), [])
  return { classes, texts, frames }
}

test('the trend overlays the hit-rate curve on the bars under one shared axis', async () => {
  const { classes, texts, frames } = await renderTrend(trendPayload())

  assert.equal(classes.filter((name) => name === 'dtu-chartBars').length, 1, 'the bars keep one plot')
  assert.equal(classes.filter((name) => name === 'dtu-chartHit').length, 0, 'the standalone hit-rate strip is gone')
  assert.equal(classes.filter((name) => name === 'dtu-line').length, 0, 'the daily-total curve is gone')
  assert.equal(classes.filter((name) => name === 'dtu-axisX').length, 1, 'the X axis is drawn once, under the one plot')
  assert.equal(classes.filter((name) => name === 'dtu-axisHit').length, 1, 'the band labels sit on the right of that plot')
  // Bars and curve in one plot frame: a strip of its own would break the overlay.
  assert.ok(frames.bars?.includes('dtu-chartBars'), 'the bars sit inside the plot area')
  assert.ok(frames.curve?.includes('dtu-chartBars'), 'the curve overlays the bars in that same plot area')
  assert.ok(frames.curve?.includes('dtu-hitPlot'), 'the curve keeps the shared inset frame')
  assert.match(frames.curveD, /^M/, 'the hit rate is one smooth path, not a polyline')
  assert.equal(frames.curveProps.opacity, 1, 'the line is solid; the halo does the lifting')
  assert.equal(frames.curveProps.strokeWidth, 2, 'the line reads at 2px over the bars')
  // Without the halo the line disappears into a filled column: same path, panel
  // colour, wider, translucent — and painted before the line it lifts.
  assert.ok(frames.halo, 'the halo path is drawn under the curve')
  assert.equal(frames.haloD, frames.curveD, 'the halo traces the very same curve')
  assert.equal(frames.haloProps.stroke, 'var(--dsw-alias-bg-layer-1)', 'the halo is the panel colour')
  assert.ok(frames.haloProps.strokeWidth >= 3, 'the halo is wider than the line it surrounds')
  assert.equal(frames.haloProps.opacity, 0.75, 'the halo is translucent')
  assert.equal(frames.haloProps.pointerEvents, 'none', 'the halo never eats a hover')
  assert.equal(frames.haloProps.strokeLinecap, 'round', 'the halo ends round, like the line it lifts')
  assert.equal(frames.haloProps.fill, 'none', 'the halo is a stroke, not a shape')
  assert.deepEqual(
    frames.pathOrder,
    ['var(--dsw-alias-bg-layer-1)', 'var(--dtu-hit)'],
    'the halo is painted first, the hit-rate line on top of it',
  )
  // The markers float too: a panel-coloured ring on real days, never on empty
  // ones — and it rides on box-shadow, so the 5px dot keeps its size and hit area.
  const realDots = frames.dots.filter((dot) => !dot.empty)
  assert.equal(realDots.length, 3, 'three of the five days carry a real marker')
  for (const dot of realDots) {
    assert.ok(
      /var\(--dsw-alias-bg-layer-1\)/.test(dot.boxShadow ?? ''),
      `each marker is ringed in the panel colour, got ${dot.boxShadow}`,
    )
  }
  const emptyDots = frames.dots.filter((dot) => dot.empty)
  assert.equal(emptyDots.length, 2, 'the two rateless days keep a marker for hover')
  for (const dot of emptyDots) {
    assert.equal(dot.boxShadow, undefined, 'the empty-day marker stays transparent and unringed')
  }
  assert.ok(
    texts.includes('柱按 token 堆叠，缓存命中率曲线叠加在同一张图上（右侧为真实百分比）'),
    'the head hint describes the overlay instead of two stacked strips',
  )
})

test('the hit-rate band scales to the visible days with 10% headroom', async () => {
  const { frames, texts } = await renderTrend(trendPayload())
  // rates: 95%, 90%, 95% -> min 90, max 95, span 5, pad 0.5 -> axis 89.5-95.5
  assert.ok(texts.includes('89.5%'), 'the lower bound is min - 10% of the span')
  assert.ok(texts.includes('95.5%'), 'the upper bound is max + 10% of the span')
  assert.ok(texts.includes('92.5%'), 'the middle label is the band centre')
  // The right gutter reads those real percentages: lo at the bottom of the plot,
  // the band centre on the middle gridline, hi at the top of the whole chart.
  assert.deepEqual(
    frames.rateLabels,
    [
      { text: '89.5%', top: '100%' },
      { text: '92.5%', top: '50%' },
      { text: '95.5%', top: '0%' },
    ],
    'the band bounds label the right gutter at their mapped heights',
  )
  const numbers = (frames.curveD.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
  // the path is 'M x,y' plus 6 coordinates per cubic segment, so a day's own y
  // sits at index 1 and at 2 + 6 * segment + 5; the in-between y's are control
  // points and must not be mistaken for plotted days.
  const dayY = [numbers[1], ...[0, 1].map((segment) => numbers[2 + 6 * segment + 5])]
  assert.ok(dayY.every((y) => y >= 0 && y <= 100), 'every plotted day sits inside the plot')
  // the two empty days carry no rate, so only three points are plotted; 95% sits 8.33%
  // down from the band top (89.5-95.5) and 90% sits 91.67% down — the band still
  // spans the whole bar plot, so the overlay geometry is unchanged by stacking.
  assert.deepEqual(dayY, [8.33, 91.67, 8.33], '95% near the top, 90% near the bottom')
})

test('the curve, the dots and the hover line stay inside the shared inset frames', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext({ summary: async () => ({ ok: true, value: trendPayload() }) })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const main = record.slots.find((item) => item.options?.name === 'main')

  // Walk a rendered tree, remembering each node's chain of class names.
  const framesOf = (tree) => {
    const frames = []
    const walk = (node, chain) => {
      if (node === null || node === undefined || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach((child) => walk(child, chain))
      const names = typeof node.props?.className === 'string' ? node.props.className.split(' ') : []
      const next = names.length > 0 ? [...chain, ...names] : chain
      if (names.length > 0 || node.tag === 'svg') frames.push({ node, chain: next })
      walk(node.children, next)
    }
    walk(tree, [])
    return frames
  }
  // The curve and the dots share the bars' inset frame, or they drift off it.
  const idle = framesOf(render({ type: main.component, props: main.options.inject() }))
  const dots = idle.filter((frame) => frame.chain.includes('dtu-hitDot'))
  assert.equal(dots.length, 5, 'one dot per column, empty days included')
  for (const dot of dots) assert.ok(dot.chain.includes('dtu-hitPlot'), 'a dot outside .dtu-hitPlot would not sit on the curve')
  const curve = idle.find((frame) => frame.node.tag === 'svg' && frame.node.props.preserveAspectRatio === 'none')
  assert.ok(curve, 'the hit-rate curve must be drawn')
  assert.ok(curve.chain.includes('dtu-hitPlot'), 'the curve lives in the same inset frame as the dots')
  assert.ok(curve.chain.includes('dtu-chartBars'), 'the curve overlays the bars instead of owning a strip')

  // Drive TrendSection directly to observe the hover tree: real React re-renders
  // after onMouseEnter, and the fake harness keeps hook state only across
  // back-to-back invocations of the same component.
  const findElement = (node, predicate) => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findElement(child, predicate)
        if (hit) return hit
      }
      return null
    }
    if (node.type !== undefined && predicate(node)) return node
    return findElement(node.props?.children, predicate)
  }
  const dash = main.component(main.options.inject())
  const body = dash.props.children
  hooks = []
  hookIndex = 0
  const trendElement = findElement(
    body.type(body.props),
    (el) => typeof el.type === 'function' && el.props?.days && el.props?.groups && el.props?.groupBy !== undefined,
  )
  assert.ok(trendElement, 'the trend section element must be reachable for the hover drive')
  hooks = []
  hookIndex = 0
  const beforeHover = trendElement.type(trendElement.props)
  const column = findElement(beforeHover, (el) => el.props?.className === 'dtu-col')
  assert.ok(column, 'a column must carry the hover handler')
  column.props.onMouseEnter()
  hookIndex = 0 // replay the component with the hook state the handler just set
  const hovered = framesOf(render(trendElement.type(trendElement.props)))
  const cursor = hovered.find((frame) => frame.chain.includes('dtu-cursor'))
  assert.ok(cursor, 'hovering a column must render the cursor line')
  assert.deepEqual(
    cursor.chain.slice(-4),
    ['dtu-trend', 'dtu-plot', 'dtu-plotLine', 'dtu-cursor'],
    'the cursor hangs off the plot frame — never across the head/legend rows',
  )
  const tip = hovered.find((frame) => frame.chain.includes('dtu-tip'))
  assert.ok(tip, 'the tooltip follows the cursor')
  assert.deepEqual(
    tip.chain.slice(-3),
    ['dtu-plot', 'dtu-plotLine', 'dtu-tip'],
    'the tooltip hangs off the plot frame beside the cursor line',
  )
  const axisFrame = idle.find((frame) => frame.chain.includes('dtu-axisX'))
  assert.ok(axisFrame, 'the date band must be drawn')
  assert.deepEqual(
    axisFrame.chain.slice(-2),
    ['dtu-plot', 'dtu-axisX'],
    'the date band belongs to the plot frame, under the single chart',
  )

  // Structure alone cannot prove the insets: parse the rules and compare them.
  const styles = document.head.children[0].textContent
  const ruleBody = (name) => (styles.match(new RegExp('\\.' + name + '\\{([^}]*)\\}')) ?? [])[1]
  const trendRule = ruleBody('dtu-trend')
  assert.ok(
    trendRule && trendRule.includes('--dtu-plot-l:52px') && trendRule.includes('--dtu-plot-r:44px'),
    'the plot insets are defined once, on the trend',
  )
  for (const name of ['dtu-hitPlot', 'dtu-plotLine', 'dtu-bars', 'dtu-axisX', 'dtu-grid']) {
    const body = ruleBody(name)
    assert.ok(body, `.${name} must exist`)
    assert.ok(
      body.includes('left:var(--dtu-plot-l);right:var(--dtu-plot-r)'),
      `.${name} must take its insets from the shared variables, or the pieces drift apart`,
    )
  }
  // The rate labels live in the right gutter, keyed to the same right inset.
  const axisHit = ruleBody('dtu-axisHit')
  assert.ok(
    axisHit.includes('right:0') && axisHit.includes('width:var(--dtu-plot-r)'),
    'the rate labels occupy the right inset gutter, beside the plot',
  )
  assert.ok(axisHit.includes('text-align:left'), 'the gutter labels read left-aligned, away from the bars')
  assert.ok(!ruleBody('dtu-chartHit'), 'the standalone hit-rate strip no longer exists')
  assert.ok(ruleBody('dtu-plot').includes('padding-bottom:20px'), 'the plot frame reserves the date band below the chart')
  assert.ok(
    ruleBody('dtu-plot').includes('position:relative'),
    'the plot frame must anchor the absolute plot line, or it spans the header again',
  )
  assert.ok(ruleBody('dtu-axisX').includes('bottom:2px;height:14px'), 'the date band must sit below the plot area, not under it')
  assert.ok(ruleBody('dtu-plotLine').includes('top:0;bottom:20px'), 'the cursor spans the plot and stops where the axis band starts')
  // The hover box follows its content and never wraps a long model name.
  const tipRule = ruleBody('dtu-tip')
  assert.ok(tipRule.includes('width:max-content'), 'the box follows its content instead of squeezing it')
  assert.ok(tipRule.includes('max-width:calc(100% - 16px)'), 'and never grows past the plot')
  const keyRule = ruleBody('dtu-tipKey')
  assert.ok(
    keyRule.includes('white-space:nowrap') && keyRule.includes('text-overflow:ellipsis'),
    'a long model name is ellipsised on one line, never wrapped',
  )
})

test('the heatmap renders a Monday-aligned calendar with axes and a metric switch', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const main = record.slots.find((item) => item.options?.name === 'main')
  const tree = render({ type: main.component, props: main.options.inject() })
  const text = collect(tree).join(' ')

  // The fixture has three days with turns but only two with tokens, so the
  // default metric lands on the richer dimension instead of an empty grid.
  assert.match(text, /近 3 周共 3 天有活动 · 合计 9 轮/, 'the calendar summarises its own window')
  assert.match(text, /Tokens/)
  assert.match(text, /轮次/)
  assert.match(text, /较少/)
  assert.match(text, /较多/)

  const classes = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props && typeof node.props.className === 'string') classes.push(node.props.className)
    walk(node.children)
  }
  walk(tree)
  const cells = classes.filter((name) => name === 'dtu-cell').length
  const weeks = classes.filter((name) => name === 'dtu-week').length
  assert.equal(weeks, 3, 'one column per week')
  // 7 days per week column, plus the four legend swatches.
  assert.equal(cells, 3 * 7 + 4)
  assert.ok(classes.includes('dtu-weekdays'), 'weekday labels exist')
  assert.ok(classes.includes('dtu-heatMonths'), 'month labels exist')
  assert.ok(classes.some((name) => name === 'dtu-monthCell'), 'the month axis is laid out')

  // The weekday axis labels Monday, Wednesday and Friday down its column.
  const weekday = []
  const collectWeekdays = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectWeekdays)
    if (node.props?.className === 'dtu-weekdays') weekday.push(...collect(node.children))
    collectWeekdays(node.children)
  }
  collectWeekdays(tree)
  assert.deepEqual(weekday, ['一', '', '三', '', '五', '', ''])

  // The five-colour scale paints directly; opacity would grade it a second time.
  const fills = []
  const collectFills = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectFills)
    if (node.props?.className === 'dtu-cellFill') fills.push(node)
    collectFills(node.children)
  }
  collectFills(tree)
  assert.ok(fills.length > 0, 'the legend and the active days must paint their swatches')
  for (const fill of fills) {
    assert.match(
      String(fill.props.style.background),
      /^(transparent|var\(--dtu-heat-[1-4]\))$/,
      'a day paints a scale colour directly, or stays bare when it has no activity',
    )
    assert.ok(!('opacity' in fill.props.style), 'the colour scale must not be graded a second time by opacity')
  }
  assert.ok(
    fills.some((fill) => String(fill.props.style.background) === 'transparent'),
    'a day with nothing on it keeps the box but drops the paint',
  )

  // Every day cell declares its level and its date, exactly one of them is today,
  // and the calendar ends on that very cell.
  const calCells = []
  const collectCells = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectCells)
    if (node.props?.className === 'dtu-cell' && node.props?.['data-day']) calCells.push(node)
    collectCells(node.children)
  }
  collectCells(tree)
  assert.equal(calCells.length, 21, 'three weeks of day cells')
  for (const cell of calCells) {
    assert.match(String(cell.props['data-level']), /^[0-4]$/, 'a day cell carries the step it was painted with')
    assert.ok(!('title' in cell.props), 'the native title gave way to the dashboard tooltip')
  }
  const ringed = calCells.filter((cell) => cell.props['data-today'] === 'true')
  assert.equal(ringed.length, 1, 'exactly one cell is today')
  assert.equal(ringed[0].props['data-day'], dayKeyAgo(0), 'and it is the local date the calendar ends on')
  assert.ok(
    calCells.indexOf(ringed[0]) >= calCells.length - 7,
    'the today ring lands inside the last column, whatever weekday today is',
  )

  const styles2 = document.head.children[0].textContent
  assert.ok(
    /\.dtu-heat \.dtu-cell\[data-level="0"\]\{[^}]*background:transparent[^}]*var\(--dtu-heat-0\)\}/.test(styles2),
    'an empty day is a step-0 hairline, not a solid block',
  )
  assert.ok(
    /\.dtu-heat \.dtu-cell\[data-today="true"\] \.dtu-cellFill\{[^}]*--dsw-alias-bg-layer-1[^}]*--dsw-alias-label-primary\)\}/.test(styles2),
    'today wears two rings, so one of them always reads against the cell colour',
  )
  // The tooltip was the scrollbar's real cause: once a token count gets long it
  // is wider than the 160px min-width, so at the edge columns it poked out of the
  // scrolling box. Nothing scrolls now — 53 flexible columns always fit — and the
  // box pins its own width so the 50%-offset clamp is exact rather than a guess.
  assert.ok(!styles2.includes('.dtu-heatScroll'), 'the scrolling box is gone')
  const tipRule = (styles2.match(/\.dtu-tipHeat\{([^}]*)\}/) ?? [])[1]
  assert.ok(tipRule?.includes('top:22px'), 'the box sits just under the month axis')
  // A flip stays inside only while one anchor can cover the box: this cap is the
  // caliper. Left-anchored at the half-way column the box ends at 25px + span,
  // right-anchored it starts at 25px — inside the calendar either way, whatever
  // width the content asks for.
  assert.ok(
    tipRule.includes('max-width:calc(50% - 25px)'),
    'the box may never be wider than the half-span it leans across',
  )

  const styles = document.head.children[0].textContent
  const ruleBody = (name) => (styles.match(new RegExp('\\.' + name + '\\{([^}]*)\\}')) ?? [])[1]
  // 15px either side: the calendar is centred in the card instead of butting
  // against its edges, and the columns share whatever width is left over.
  assert.ok(
    ruleBody('dtu-heatInner').includes('margin-inline:15px') &&
      !/overflow|max-content/.test(ruleBody('dtu-heatInner')),
    'the calendar is inset and centred, clips nothing, and keeps no max-content floor to overflow with',
  )
  assert.ok(ruleBody('dtu-heatRows').includes('position:relative'), 'the calendar frame anchors the tooltip, unclipped')
  assert.ok(ruleBody('dtu-heat').includes('flex:1 1 0'), 'the day grid takes every pixel left of the weekday axis')
  assert.ok(ruleBody('dtu-week').includes('flex:1 1 0'), 'every week shares the row, shrinking with it')
  assert.ok(
    ruleBody('dtu-monthCell').includes('flex:1 1 0'),
    'the month axis shrinks on the very same basis, or the labels drift off their columns',
  )
  assert.ok(ruleBody('dtu-weekdays span').includes('flex:1 1 0'), 'the weekday labels stretch with the bands they name')
  const calendarCell = (styles.match(/\.dtu-heat \.dtu-cell\{([^}]*)\}/) ?? [])[1]
  assert.ok(
    calendarCell?.includes('width:100%') && calendarCell?.includes('aspect-ratio:1'),
    'a calendar day fills its stretched column and stays square',
  )
  assert.ok(
    ruleBody('dtu-cell').includes('width:11px'),
    'the legend swatches keep the fixed 11px box they share that class with',
  )
  // 24% of the box, not a fixed 2px: the cell is stretched now, and a fixed
  // radius would keep looking sharper the bigger the card gets.
  assert.ok(
    ruleBody('dtu-cell').includes('border-radius:24%') && ruleBody('dtu-cellFill').includes('border-radius:inherit'),
    'the corner radius is a share of the box, and the fill inherits it instead of keeping its own',
  )
  const hoverFill = (styles.match(/\.dtu-heat \.dtu-cell:hover \.dtu-cellFill\{([^}]*)\}/) ?? [])[1]
  assert.ok(
    hoverFill?.includes('filter:brightness('),
    'hover brightens a day through a property that cannot move a single box',
  )
  assert.ok(
    (styles.match(/@media \(prefers-reduced-motion: reduce\)\{([^}]*)\}/) ?? [])[1]?.includes('transition:none'),
    'the motion is opt-out for anyone who asks for less of it',
  )
})

test('hovering a day raises the dashboard tooltip, anchored like the trend one', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const today = dayKeyAgo(0)
  const shown = render(driveComponent(heatmapElementOf(record), 'day ' + today, pickDay(today)))

  let tip = null
  const findTip = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(findTip)
    if (String(node.props?.className).split(' ').includes('dtu-tip')) tip = node
    findTip(node.children)
  }
  findTip(shown)
  assert.ok(tip, 'hovering a calendar day raises the same tooltip box the trend chart uses')
  assert.equal(tip.props['data-day'], today, 'the box names the hovered day')
  const lines = [tip.children].flat().map((child) => collect(child).join(' '))
  assert.deepEqual(
    lines,
    [today, 'Tokens 125万', '轮次 4', '请求 5'],
    'four lines: the date on its own, then one figure per row, like the trend tooltip',
  )
  // Today is in the last of three columns, so its box hangs off the column's
  // right edge and grows leftwards — it can never cross the calendar's edge.
  assert.equal(
    tip.props.style.left,
    'calc(25px + (100% - 25px) * 0.833333)',
    'the box is anchored on the hovered column, not centred on it',
  )
  assert.equal(
    tip.props.style.transform,
    'translateX(-100%)',
    'a column in the right half grows leftwards, away from the edge it is near',
  )

  // The leftmost column anchors the other way round: same anchor point, but the
  // box grows rightwards instead.
  tip = null
  findTip(
    render(
      driveComponent(
        heatmapElementOf(record),
        'first day',
        // The legend swatches share the class, so the first *calendar* cell is
        // the one that carries a date (and a hover handler).
        (tree) => findElement(tree, (el) => el.props?.className === 'dtu-cell' && el.props?.['data-day']),
      ),
    ),
  )
  assert.ok(tip, 'the leftmost column raises the same box')
  assert.equal(tip.props.style.left, 'calc(25px + (100% - 25px) * 0.166667)', 'anchored on its own column')
  assert.equal(tip.props.style.transform, 'none', 'a column in the left half grows rightwards')

  // One mount, two steps: hovering raises the box, moving off the cell clears it.
  const heat = heatmapElementOf(record)
  hooks = []
  hookIndex = 0
  const enter = heat.type(heat.props)
  findElement(enter, (el) => el.props?.['data-day'] === today).props.onMouseEnter()
  hookIndex = 0
  const afterEnter = heat.type(heat.props)
  assert.ok(
    findElement(afterEnter, (el) => String(el.props?.className).split(' ').includes('dtu-tip')),
    'the hover state raises the box',
  )
  findElement(afterEnter, (el) => el.props?.['data-day'] === today).props.onMouseLeave()
  hookIndex = 0
  const afterLeave = heat.type(heat.props)
  assert.equal(
    findElement(afterLeave, (el) => String(el.props?.className).split(' ').includes('dtu-tip')),
    null,
    'and moving off the cell takes it away again',
  )
})

test('the footer stacks one fact per line and never splits a quoted term', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const main = record.slots.find((item) => item.options?.name === 'main')
  const tree = render({ type: main.component, props: main.options.inject() })

  const lines = []
  const quoted = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (node.props?.className === 'dtu-foot') lines.push(...[node.children].flat())
    if (node.props?.className === 'dtu-nb') quoted.push(collect(node).join(''))
    walk(node.children)
  }
  walk(tree)

  assert.equal(lines.length, 3, 'one fact per line, instead of three ragged wrapping items')
  assert.deepEqual(
    quoted,
    ['桌面·网页', '命令行·机器人'],
    'each surface name is its own nowrap span; the quotes belong to the sentence',
  )
  assert.match(collect(lines[2]).join(''), /^来源按本地可观测信号推断：/, 'the note still reads as one sentence')
  assert.match(collect(lines[2]).join(''), /指无客户端的会话。$/, 'and still ends where it used to')

  const styles = document.head.children[0].textContent
  const footRule = (styles.match(/\.dtu-foot\{([^}]*)\}/) ?? [])[1]
  assert.ok(footRule?.includes('flex-direction:column'), 'the rule stacks the three facts')
  assert.ok(!footRule.includes('flex-wrap'), 'wrap is what produced the ragged line breaks')
  assert.ok(!styles.includes('max-width:360px'), 'the arbitrary 360px clamp on the note is gone')
  assert.ok(
    (styles.match(/\.dtu-nb\{([^}]*)\}/) ?? [])[1]?.includes('white-space:nowrap'),
    'and the guard class the markup relies on really exists',
  )
})

test('the Host descriptor and the Client contribution agree', async () => {
  const registered = []
  const provided = []
  const attached = []
  const configEditor = {
    configuration: () => [{ entry: { id: 'include:dsh-desktop-token-usage', options: { name: 'dsh-desktop-token-usage' } } }],
    edit: async () => {},
  }
  const hostCtx = {
    inject: (deps, callback) => {
      assert.deepEqual(deps, ['typert'])
      const remoteCtx = {
        typert: { register: (contribution) => { registered.push(contribution); return () => {} } },
        reflect: { provide: (name, value, check) => { provided.push({ name, value, check }); return () => {} } },
        effect: () => {},
        inject: (innerDeps, innerCallback) => {
          assert.deepEqual(innerDeps, ['configEditor'])
          innerCallback({ configEditor })
          attached.push(true)
        },
      }
      callback(remoteCtx)
    },
  }
  const host = await import('../index.js')
  assert.deepEqual(Object.keys(host).sort(), ['Config', 'apply'], 'the Host half exports only its Config and apply')
  host.apply(hostCtx)
  assert.equal(attached.length, 1, 'the Loader config editor is picked up when the profile provides one')

  assert.equal(registered.length, 1, 'the Host must register exactly one contribution')
  const hostContribution = registered[0]
  const hostDescriptor = (method) => hostContribution.invocations.find((item) => item.method === method)

  // The service and its binding are what `validateBinding` in the gateway checks.
  assert.equal(provided.length, 1)
  const service = provided[0].value
  assert.equal(provided[0].name, hostDescriptor('summary').service, 'the provided service key must match the descriptor')
  for (const method of ['summary', 'config', 'setConfig']) {
    assert.equal(typeof Object.getPrototypeOf(service)[method], 'function', `${method} belongs on the prototype`)
  }
  assert.deepEqual(Object.keys(service.typertRemote).sort(), ['namespace', 'service', 'serviceKey'])
  assert.equal(service.typertRemote.service, service)
  assert.equal(service.typertRemote.serviceKey, hostDescriptor('summary').service)
  assert.equal(service.typertRemote.namespace, hostDescriptor('summary').namespace)

  const { plugin } = loadClient()
  const { ctx, record } = fakeContext()
  plugin.apply(ctx)
  const clientDescriptors = record.mounted[0].descriptors

  assert.equal(hostContribution.package, record.mounted[0].package)
  assert.equal(hostContribution.invocations.length, 3, 'summary, config and setConfig')
  assert.equal(clientDescriptors.length, 3)
  for (const clientDescriptor of clientDescriptors) {
    const host = hostDescriptor(clientDescriptor.method)
    assert.ok(host, `the Host must declare ${clientDescriptor.method}`)
    for (const key of ['id', 'service', 'namespace', 'method']) {
      assert.equal(clientDescriptor[key], host[key], `${clientDescriptor.method}.${key} disagrees between the halves`)
    }
    assert.deepEqual(plain(clientDescriptor.invocation), plain(host.invocation))
    assert.equal(clientDescriptor.result.typeSymbol, host.result.typeSymbol)
    assert.equal(clientDescriptor.parameters.length, host.parameters.length)
    host.parameters.forEach((hostParam, index) => {
      const clientParam = clientDescriptor.parameters[index]
      assert.equal(clientParam.name, hostParam.name)
      assert.equal(clientParam.wire, hostParam.wire)
      assert.equal(clientParam.source, hostParam.source)
      assert.equal(clientParam.acceptsUndefined, hostParam.acceptsUndefined)
      assert.equal(clientParam.codec.typeSymbol, hostParam.codec.typeSymbol)
    })
  }

  // The declared filter codec must survive the values the browser actually sends.
  const summary = hostDescriptor('summary')
  const parse = summary.parameters[0].codec.create().parse
  assert.deepEqual(plain(parse({ sinceMs: 1_790_000_000_000, untilMs: null, sources: ['client'] })), {
    sinceMs: 1_790_000_000_000,
    untilMs: null,
    sources: ['client'],
  })
  assert.deepEqual(plain(parse({ sinceMs: 'nonsense', sources: ['bogus'] })), {
    sinceMs: null,
    untilMs: null,
    sources: null,
  })
  assert.equal(parse(undefined), undefined)
  assert.throws(() => parse('nope'))

  // The result codec must accept what the Host's summarizer returns.
  assert.ok(summary.result.create().parse(summaryPayload()))

  // The write codec clamps numbers and whitelists the two enums.
  const patch = hostDescriptor('setConfig').parameters[0].codec.create().parse
  assert.deepEqual(plain(patch({ hours: 99, days: -3 })), { hours: 23, days: 0 })
  assert.deepEqual(plain(patch({ hours: 6, days: 7 })), { hours: 6, days: 7 })
  assert.deepEqual(plain(patch({ hours: 6, days: 7, groupBy: 'provider', palette: 'cvd' })), {
    hours: 6,
    days: 7,
    groupBy: 'provider',
    palette: 'cvd',
  })
  assert.deepEqual(plain(patch({ groupBy: 'nonsense', palette: 'nope' })), { groupBy: 'both', palette: 'primer' })
  assert.throws(() => patch('nope'))
  assert.ok(
    hostDescriptor('config').result.create().parse({ hours: 6, days: 7, groupBy: 'both', palette: 'primer', writable: true }),
  )
  assert.ok(
    hostDescriptor('config').result.create().parse({ hours: 0, days: 0, writable: false }),
    'an older Host without the two new keys must still parse',
  )

  // The form hardcodes its six <option> values — the Client cannot import the
  // Host's schema — so pin both halves to each other: the option sets must equal
  // the Config schema's enums, and the write codec must accept every option.
  const configSlot = record.slots.find((item) => item.options?.name === 'plugins.bundle.config')
  const formTree = render({ type: configSlot.component, props: { entryKey: 'dsh-desktop-token-usage', view: 'page' } })
  const optionSets = []
  const collectSelects = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(collectSelects)
    if (node.tag === 'select') {
      const values = []
      const collectOptions = (child) => {
        if (!child || typeof child !== 'object') return
        if (Array.isArray(child)) return child.forEach(collectOptions)
        if (child.tag === 'option') values.push(child.props.value)
        collectOptions(child.children)
      }
      collectOptions(node.children)
      optionSets.push(values)
    }
    collectSelects(node.children)
  }
  collectSelects(formTree)
  assert.equal(optionSets.length, 2, 'both enums must be selects in the form')
  const schemaEnums = (key) => host.Config.dict[key].list.map((member) => member.value).sort()
  assert.deepEqual([...optionSets[0]].sort(), schemaEnums('groupBy'), 'the groupBy options must match the Host schema')
  assert.deepEqual([...optionSets[1]].sort(), schemaEnums('palette'), 'the palette options must match the Host schema')
  for (const [key, values] of [['groupBy', optionSets[0]], ['palette', optionSets[1]]]) {
    for (const value of values) {
      assert.equal(patch({ [key]: value })[key], value, `the Host must accept its own ${key} value ${value}`)
    }
  }
})

// ── locale ──────────────────────────────────────────────────────────────────

/**
 * Every text node the three seats render under one language configuration.
 * `locale: null` is a Host whose locale service is missing, and `navigator` is
 * what the browser would report in that case.
 */
async function textsOf({ active = 'zh', locale = true, navigator: nav, summary } = {}) {
  const { plugin } = loadClient({ navigator: nav })
  const { ctx, record } = fakeContext({
    active,
    ...(locale === null ? { locale: null } : {}),
    ...(summary ? { summary } : {}),
  })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const texts = []
  for (const name of ['main', 'sidebar.footer.action', 'plugins.bundle.config']) {
    const entry = record.slots.find((item) => item.options?.name === name)
    const props = typeof entry.options.inject === 'function' ? entry.options.inject() : {}
    texts.push(...collect(render({ type: entry.component, props })))
  }
  return { texts, text: texts.join(' '), record }
}

test('the dashboard renders in the language the locale service reports', async () => {
  const { text } = await textsOf({ active: 'en' })
  assert.ok(text.includes('Last 7 days'), 'the range chips follow the language')
  assert.ok(text.includes('Daily token trend'))
  assert.ok(text.includes('Usage breakdown'))
  assert.ok(text.includes('Cache hit rate'))
  assert.ok(text.includes('Average cache hit rate'))
  assert.ok(
    !/最近 7 天|用量拆分|缓存命中率|配置窗口/.test(text),
    'no Chinese copy may leak into an English dashboard',
  )
  // Intl, not a hand-written table: English groups thousands, shortens millions
  // and drops the trailing zero a fixed one-decimal percentage used to print.
  assert.ok(text.includes('5,200'), 'grouped thousands')
  assert.ok(text.includes('80%'), 'a percentage with no trailing zero')
  // The window label comes from the block id plus the card's own figures, not
  // from the Chinese string the Host still ships for older clients.
  assert.ok(text.includes('Last 6 hours'), 'the configured window is labelled locally')
})

test('switching the language shows on the next render, with no reload', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext({ active: 'zh' })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const main = record.slots.find((item) => item.options?.name === 'main')
  const props = main.options.inject()
  const dashboard = () => collect(render({ type: main.component, props })).join(' ')
  assert.ok(dashboard().includes('最近 7 天'))
  record.locale.setActive('en')
  assert.ok(dashboard().includes('Last 7 days'), 'the view re-reads the active language')
  // The registered catalog is what DSH lists; the packs are owned effects.
  assert.deepEqual(
    record.languages.map((pack) => pack.id),
    ['zh-TW', 'zh-HK', 'de', 'fr', 'es', 'it', 'ja', 'ko'],
    'every language pack must be added to the catalog',
  )
  assert.deepEqual(
    record.dictionaries.filter((entry) => entry.ns === 'dsh-desktop-token-usage').map((entry) => entry.id),
    ['zh', 'en', 'zh-TW', 'zh-HK', 'de', 'fr', 'es', 'it', 'ja', 'ko'],
    'one dictionary per shipped language, the two built-in locales together first',
  )
})

test('without a locale service the browser decides, and an unsupported language is English', async () => {
  const zh = await textsOf({ locale: null, navigator: { languages: ['pl-PL', 'zh-CN'] } })
  assert.ok(zh.text.includes('最近 7 天'), 'the first supported browser language wins, not the first one')
  // Ordered lists are matched in order, so the second entry must not win: the
  // Chinese tag in front of it is the one that decides. (What `zh-Hant-TW` reads
  // like is asserted per language, against each pack's own dictionary.)
  const traditional = await textsOf({ locale: null, navigator: { languages: ['zh-Hant-TW', 'ja-JP'] } })
  assert.ok(!traditional.text.includes('過去 7'), 'the first supported browser entry wins, not the one behind it')
  const none = await textsOf({ locale: null, navigator: { languages: ['pl-PL', 'sv-SE'] } })
  assert.ok(none.text.includes('Last 7 days'), 'an unsupported browser language falls back to English')
  const bare = await textsOf({ locale: null })
  assert.ok(bare.text.includes('Last 7 days'), 'a page with no navigator at all renders English, not a crash')
  const unknown = await textsOf({ active: 'pl' })
  assert.ok(unknown.text.includes('Last 7 days'), 'a locale we have no dictionary for renders English')
})

/**
 * The dictionaries that are actually in the tree. Every check below is driven by
 * this list, so it covers a language as soon as its file lands — and never asks
 * for a pack the release does not ship.
 */
function shippedLocales() {
  return fs
    .readdirSync(path.join(root, 'locales'))
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.replace(/\.json$/, ''))
    .sort()
}

/** A rendered string that is a dictionary key means the lookup missed. */
const LOOKS_LIKE_A_KEY = /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9-]+)+$/

test('every shipped dictionary renders its own copy', async () => {
  const ids = shippedLocales()
  // Placeholder-free, non-plural labels: their text reaches the DOM as-is.
  const probes = ['dash.title', 'section.breakdown', 'card.hitRate', 'action.refresh', 'source.subagent']
  for (const id of ids) {
    const dict = JSON.parse(fs.readFileSync(path.join(root, 'locales', `${id}.json`), 'utf8'))
    const { text } = await textsOf({ active: id })
    for (const key of probes) {
      assert.ok(text.includes(dict[key]), `[${id}] ${key} must render as its own translation`)
    }
  }
})

test('a region or script subtag resolves to the language under it', async () => {
  const ids = shippedLocales()
  for (const [tag, id] of [['de-AT', 'de'], ['ja-JP', 'ja'], ['zh-CN', 'zh'], ['zh-Hant-TW', 'zh-TW']]) {
    if (!ids.includes(id)) continue
    const dict = JSON.parse(fs.readFileSync(path.join(root, 'locales', `${id}.json`), 'utf8'))
    const { text } = await textsOf({ locale: null, navigator: { languages: [tag] } })
    assert.ok(text.includes(dict['dash.title']), `${tag} must resolve to the ${id} dictionary`)
  }
})

test('no dictionary key is ever rendered, in any shipped language', async () => {
  const ids = shippedLocales()
  assert.ok(ids.length >= 2, 'the dictionaries must be in the tree')
  for (const id of ids) {
    const { texts } = await textsOf({ active: id })
    for (const text of texts) {
      assert.ok(
        !LOOKS_LIKE_A_KEY.test(text),
        `[${id}] rendered a dictionary key instead of copy: "${text}"`,
      )
    }
  }
})

test('a count inflects through the language own plural categories', async () => {
  const sidebarWith = async (turns, active) => {
    const payload = summaryPayload()
    payload.card.blocks = [payload.card.blocks[0]]
    payload.card.blocks[0].turns = turns
    const { text } = await textsOf({ active, summary: async () => ({ ok: true, value: payload }) })
    return text
  }
  assert.ok((await sidebarWith(1, 'en')).includes('1 turn'), 'English has a singular form')
  assert.ok((await sidebarWith(2, 'en')).includes('2 turns'), 'and a plural one')
  assert.ok((await sidebarWith(1, 'zh')).includes('1 轮'), 'Chinese has one form for every count')
  assert.ok((await sidebarWith(2, 'zh')).includes('2 轮'))
})

test('a language the service already ships is not added twice, and never fatal', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext({ active: 'zh' })
  // DSH could ship a language this plugin also carries (a later built-in); the
  // service refuses the duplicate, and the dashboard must still mount.
  record.locale.addLanguage = () => {
    throw new Error('locale "de" is already registered')
  }
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const main = record.slots.find((item) => item.options?.name === 'main')
  const text = collect(render({ type: main.component, props: main.options.inject() })).join(' ')
  assert.ok(text.includes('最近 7 天'), 'the dashboard still renders')
  assert.ok(
    record.dictionaries.some((entry) => entry.id === 'de'),
    'the dictionary is registered even without our language definition',
  )
})

test('a locale service that arrives after the first render still takes over', async () => {
  const { plugin } = loadClient()
  const { ctx, record } = fakeContext({ deferLocale: true })
  plugin.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const main = record.slots.find((item) => item.options?.name === 'main')
  const props = main.options.inject()
  const dashboard = () => collect(render({ type: main.component, props })).join(' ')
  assert.ok(dashboard().includes('Last 7 days'), 'before the service arrives, the browser decides')
  assert.equal(record.locale.stats.subscribes, 0, 'there is nothing to subscribe to yet')

  record.releaseLocale()
  assert.equal(record.locale.stats.subscribes, 1, 'the hub takes the service when it appears')
  assert.deepEqual(
    record.languages.map((pack) => pack.id),
    ['zh-TW', 'zh-HK', 'de', 'fr', 'es', 'it', 'ja', 'ko'],
    'the catalog is registered just the same',
  )
  assert.ok(dashboard().includes('最近 7 天'), 'and the dashboard follows it')

  const registered = record.effects.find((entry) => entry.label === 'dsh-desktop-token-usage: locale subscription')
  registered.cleanup()
  assert.equal(record.locale.stats.unsubscribes, 1, 'unloading gives the service back')
  assert.ok(dashboard().includes('Last 7 days'), 'with no service the browser decides again')
})

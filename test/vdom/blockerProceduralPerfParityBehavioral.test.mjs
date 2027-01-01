import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadProcedural() {
	const result = await esbuild.build({
		entryPoints: ['src/blocker/procedural.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function makeElement(tag, attrs = [], children = []) {
	const el = {
		tagName: tag.toUpperCase(),
		_attrs: new Map(attrs),
		_children: children,
		_parent: null,
		_style: new Map(),
		getAttributeNames() {
			return [...this._attrs.keys()];
		},
		getAttribute(name) {
			return this._attrs.has(name) ? this._attrs.get(name) : null;
		},
		setAttribute(name, val) {
			this._attrs.set(name, String(val));
		},
		removeAttribute(name) {
			this._attrs.delete(name);
		},
		remove() {},
		closest() {
			return null;
		},
		textContent: '',
		style: {
			setProperty(k, v, priority) {
				el._style.set(k, priority ? `${v} !${priority}` : v);
			},
		},
	};
	for (const c of children) c._parent = el;
	return el;
}

function makeNatives(counters = {}) {
	return {
		getAttribute(name) {
			counters.getAttribute = (counters.getAttribute ?? 0) + 1;
			return this.getAttribute(name);
		},
		getAttributeNames() {
			return this.getAttributeNames();
		},
		setAttribute(name, val) {
			this.setAttribute(name, val);
		},
		removeAttribute(name) {
			this.removeAttribute(name);
		},
		remove() {
			this.remove();
		},
		parentElement() {
			return this._parent;
		},
		closest(sel) {
			return this.closest(sel);
		},
		textContent() {
			return this.textContent;
		},
		styleOf(el) {
			return el.style;
		},
		setProperty(k, v, priority) {
			this.setProperty(k, v, priority);
		},
		getComputedStyle(el, pseudo) {
			counters.getComputedStyle = (counters.getComputedStyle ?? 0) + 1;
			return el._computed?.[pseudo ?? 'base'] ?? {};
		},
		getPropertyValue(prop) {
			return this[prop] ?? '';
		},
		evaluate() {
			return { snapshotLength: 0 };
		},
		snapshotLength() {
			return this.snapshotLength;
		},
		snapshotItem() {
			return null;
		},
		nodeType() {
			return 1;
		},
	};
}

test('select() handles 0, 1, and multiple nodes with combinators and errors', async () => {
	const { compileFilter } = await loadProcedural();
	const a = makeElement('div', [['id', 'a']]);
	const b = makeElement('div', [['id', 'b']]);
	const c = makeElement('span', [['id', 'c']]);
	const parent = makeElement('section', [], [a, b]);
	const queries = [];
	const dom = {
		document: {},
		path: '/',
		queryAll(root, selector) {
			queries.push([root, selector]);
			if (selector === '.empty') return [];
			if (selector === '.one') return [a];
			if (selector === '.two') return [a, b];
			if (selector === '.dup') return [c];
			if (selector === ':scope > span') return [c];
			if (selector === ':scope > *') return [a, b];
			if (selector === ':scope > :nth-child(1) + div') return [b];
			if (selector === '.bad') throw new Error('invalid selector');
			return [];
		},
		parent: (el) => el._parent,
		closest: () => null,
		text: () => '',
		attributes: () => [],
		computed: () => '',
		xpath: () => [],
		remove: () => {},
		removeAttribute: () => {},
		removeClass: () => {},
		style: () => {},
	};

	const emptyFilter = compileFilter(
		JSON.stringify({
			selector: [
				{ type: 'css-selector', arg: '.empty' },
				{ type: 'css-selector', arg: 'span' },
			],
		}),
	);
	assert.deepEqual(emptyFilter.matches(dom), []);

	const singleRel = compileFilter(
		JSON.stringify({
			selector: [
				{ type: 'css-selector', arg: '.one' },
				{ type: 'css-selector', arg: '> span' },
			],
		}),
	);
	assert.deepEqual(singleRel.matches(dom), [c]);

	const singleSibling = compileFilter(
		JSON.stringify({
			selector: [
				{ type: 'css-selector', arg: '.one' },
				{ type: 'css-selector', arg: '+ div' },
			],
		}),
	);
	assert.deepEqual(singleSibling.matches(dom), [b]);

	const singleBad = compileFilter(
		JSON.stringify({
			selector: [
				{ type: 'css-selector', arg: '.one' },
				{ type: 'css-selector', arg: '.bad' },
			],
		}),
	);
	assert.deepEqual(singleBad.matches(dom), []);

	const multiDedup = compileFilter(
		JSON.stringify({
			selector: [
				{ type: 'css-selector', arg: '.two' },
				{ type: 'css-selector', arg: '.dup' },
			],
		}),
	);
	assert.deepEqual(multiDedup.matches(dom), [c]);
	assert.ok(parent);
});

test('matchesAttr skips getAttribute for non-matching names and falls back to attributes()', async () => {
	const { compileFilter, proceduralRunner } = await loadProcedural();
	const el1 = makeElement('div', [
		['id', 'one'],
		['class', 'card'],
		['data-foo', 'bar'],
		['data-ad', 'banner'],
	]);
	const el2 = makeElement('div', [
		['id', 'two'],
		['class', 'plain'],
		['title', 'hello'],
	]);
	const counters = {};
	const natives = makeNatives(counters);

	const filter = compileFilter(
		JSON.stringify({
			selector: [{ type: 'matches-attr', arg: 'data-ad=banner' }],
		}),
	);
	const runner = proceduralRunner(
		natives,
		globalThis,
		{ documentElement: el1 },
		'/',
		[filter],
		() => [el1, el2],
	);
	runner();
	assert.equal(counters.getAttribute, 1);
	assert.equal(el1._style.get('display'), 'none !important');
	assert.equal(el2._style.get('display'), undefined);

	// Fallback custom Dom without hasAttrMatch
	const fallbackDom = {
		document: {},
		path: '/',
		queryAll: () => [el1, el2],
		parent: () => null,
		closest: () => null,
		text: () => '',
		attributes: (el) =>
			el.getAttributeNames().map((k) => [k, el.getAttribute(k) ?? '']),
		computed: () => '',
		xpath: () => [],
		remove: () => {},
		removeAttribute: () => {},
		removeClass: () => {},
		style: () => {},
	};
	assert.deepEqual(filter.matches(fallbackDom), [el1]);
});

test('proceduralRunner caches getComputedStyle lazily per pass', async () => {
	const { compileFilter, proceduralRunner } = await loadProcedural();
	const el = makeElement('div', [['id', 'box']]);
	el._computed = {
		base: { display: 'block', visibility: 'visible' },
		'::before': { content: '"ad"' },
	};
	const counters = {};
	const natives = makeNatives(counters);

	const noCssFilter = compileFilter(
		JSON.stringify({
			selector: [{ type: 'css-selector', arg: '.none' }],
		}),
	);
	proceduralRunner(
		natives,
		globalThis,
		{ documentElement: el },
		'/',
		[noCssFilter],
		() => [],
	)();
	assert.equal(counters.getComputedStyle ?? 0, 0);

	const f1 = compileFilter(
		JSON.stringify({
			selector: [{ type: 'matches-css', arg: 'display:block' }],
		}),
	);
	const f2 = compileFilter(
		JSON.stringify({
			selector: [{ type: 'matches-css', arg: 'visibility:visible' }],
		}),
	);
	const run = proceduralRunner(
		natives,
		globalThis,
		{ documentElement: el },
		'/',
		[f1, f2],
		() => [el],
	);
	run();
	assert.equal(counters.getComputedStyle, 1);
	assert.equal(el._style.get('display'), 'none !important');
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { compileFilter, proceduralRunner } = await loadModule(
	'src/blocker/procedural.ts',
);

function makeElement(
	tag,
	{
		text = '',
		attrs = {},
		computed = {},
		parent = null,
		children = [],
		matches = {},
	} = {},
) {
	const el = {
		tag,
		text,
		attrs: new Map(Object.entries(attrs)),
		computed,
		parent,
		children,
		matches,
		removed: false,
		styles: [],
		styleObj: {
			setProperty(prop, value, priority) {
				el.styles.push([prop, value, priority]);
			},
		},
	};
	return el;
}

function makeFakeDom(elements, path = '/feed?tab=1') {
	const calls = {
		queryAll: [],
		computed: [],
		removed: [],
		removedAttrs: [],
		removedClasses: [],
		styled: [],
	};
	const dom = {
		document: { documentElement: elements[0] ?? null },
		path,
		queryAll(root, selector) {
			calls.queryAll.push([root, selector]);
			if (selector === '*' || selector === 'div') return elements;
			if (selector === ':scope > *') return root.children ?? [];
			if (selector.startsWith(':scope > :nth-child(')) {
				return root.children?.[1] ? [root.children[1]] : [];
			}
			return elements.filter((el) => el.matches[selector]);
		},
		parent: (el) => el.parent,
		closest: (el, sel) => (el.matches[sel] ? el : null),
		text: (el) => el.text,
		attributes: (el) => [...el.attrs.entries()],
		computed: (el, pseudo, prop) => {
			calls.computed.push([el, pseudo, prop]);
			const key = pseudo ? `${pseudo}:${prop}` : prop;
			return el.computed[key] ?? '';
		},
		xpath: (_expr, ctx) => (ctx ? [ctx] : []),
		remove: (el) => {
			el.removed = true;
			calls.removed.push(el);
		},
		removeAttribute: (el, name) => {
			el.attrs.delete(name);
			calls.removedAttrs.push([el, name]);
		},
		removeClass: (el, name) => {
			calls.removedClasses.push([el, name]);
		},
		style: (el, decl) => {
			calls.styled.push([el, decl]);
		},
	};
	return { dom, calls };
}

describe('src/blocker/procedural compileFilter', () => {
	test('rejects invalid JSON, empty selectors, and unknown operators', () => {
		assert.equal(compileFilter('{bad'), null);
		assert.equal(compileFilter(JSON.stringify({ selector: [] })), null);
		assert.equal(
			compileFilter(JSON.stringify({ selector: [{ type: 'unknown-op' }] })),
			null,
		);
	});

	test('emits css shortcut for plain selector with style action', () => {
		const compiled = compileFilter(
			JSON.stringify({
				selector: [{ type: 'css-selector', arg: '.banner' }],
				action: { type: 'style', arg: 'opacity: 0' },
			}),
		);
		assert.ok(compiled);
		assert.equal(compiled.css, '.banner{opacity: 0}');
		assert.equal(compiled.hides, false);
	});

	test('matches has-text, min-text-length, matches-attr, matches-css, matches-path, upward, and xpath', () => {
		const container = makeElement('section', { matches: { '.card': true } });
		const ad = makeElement('div', {
			text: 'Sponsored Post',
			attrs: { 'data-ad': 'yes', class: 'promo card' },
			computed: { color: 'rgb(255, 0, 0)', '::before:content': '"AD"' },
			parent: container,
			matches: { 'div.promo': true },
		});
		const organic = makeElement('div', {
			text: 'Hello',
			attrs: { class: 'post' },
			computed: { color: 'rgb(0, 0, 0)' },
			parent: container,
		});
		container.children = [ad, organic];
		const { dom, calls } = makeFakeDom([ad, organic], '/feed?tab=1');

		const fText = compileFilter(
			JSON.stringify({
				selector: [
					{ type: 'css-selector', arg: 'div' },
					{ type: 'has-text', arg: '/sponsored/i' },
					{ type: 'min-text-length', arg: '10' },
					{ type: 'matches-attr', arg: '"data-ad"="yes"' },
					{ type: 'matches-css', arg: 'color: rgb(255, 0, 0)' },
					{ type: 'matches-css-before', arg: 'content: "AD"' },
					{ type: 'matches-path', arg: '/^\\/feed/' },
				],
			}),
		);
		assert.ok(fText);
		assert.equal(fText.hides, true);
		assert.deepEqual(fText.matches(dom), [ad]);

		const fUp = compileFilter(
			JSON.stringify({
				selector: [
					{ type: 'css-selector', arg: 'div.promo' },
					{ type: 'upward', arg: '1' },
				],
				action: { type: 'remove' },
			}),
		);
		assert.ok(fUp);
		const matchedUp = fUp.matches(dom);
		assert.deepEqual(matchedUp, [container]);
		fUp.act(container, dom);
		assert.equal(calls.removed.length, 1);

		const fXpath = compileFilter(
			JSON.stringify({
				selector: [{ type: 'xpath', arg: '//div' }],
				action: { type: 'remove-attr', arg: 'data-ad' },
			}),
		);
		assert.ok(fXpath);
		assert.deepEqual(fXpath.matches(dom), [ad]);
		fXpath.act(ad, dom);
		assert.equal(ad.attrs.has('data-ad'), false);
	});
});

describe('src/blocker/procedural proceduralRunner', () => {
	test('caches getComputedStyle in a read pass, applies styles with !important, removes classes, and skips handled elements', () => {
		const el = makeElement('div', {
			text: 'Ad unit',
			attrs: { class: 'keep drop keep' },
			computed: { color: 'red', display: 'block' },
		});
		let getComputedCalls = 0;
		const natives = {
			getAttribute(name) {
				return this.attrs.get(name) ?? null;
			},
			setAttribute(name, value) {
				this.attrs.set(name, value);
			},
			removeAttribute(name) {
				this.attrs.delete(name);
			},
			getAttributeNames() {
				return [...this.attrs.keys()];
			},
			styleOf(target) {
				return target.styleObj;
			},
			setProperty(prop, value, priority) {
				this.setProperty(prop, value, priority);
			},
			parentElement() {
				return this.parent;
			},
			closest(sel) {
				return this.matches[sel] ? this : null;
			},
			textContent() {
				return this.text;
			},
			getComputedStyle(target) {
				getComputedCalls++;
				return target.computed;
			},
			getPropertyValue(prop) {
				return this[prop] ?? '';
			},
			remove() {
				this.removed = true;
			},
		};
		const f1 = compileFilter(
			JSON.stringify({
				selector: [{ type: 'matches-css', arg: 'color: red' }],
				action: { type: 'remove-class', arg: 'drop' },
			}),
		);
		const f2 = compileFilter(
			JSON.stringify({
				selector: [{ type: 'matches-css', arg: 'display: block' }],
			}),
		);
		const run = proceduralRunner(natives, {}, {}, '/home', [f1, f2], () => [
			el,
		]);
		run();
		assert.equal(getComputedCalls, 1);
		assert.equal(el.attrs.get('class'), 'keep keep');
		assert.deepEqual(el.styles, []);

		// Re-running skips already-handled element.
		run();
		assert.equal(getComputedCalls, 2);

		// A fresh runner with a hiding filter applies inline display: none !important.
		const el2 = makeElement('div', {
			attrs: { class: 'ad' },
			computed: { display: 'block' },
		});
		const runHide = proceduralRunner(natives, {}, {}, '/home', [f2], () => [
			el2,
		]);
		runHide();
		assert.deepEqual(el2.styles, [['display', 'none', 'important']]);
	});
});

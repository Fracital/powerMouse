import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wave12-computed-style-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: [
			`export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			`export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';`,
			`export { installWorkerBrowserParityApis } from './src/vdom/WorkerBrowserParityApis.ts';`,
		].join('\n'),
		resolveDir: root,
		sourcefile: 'wave12-computed-style-entry.ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { VirtualDocument, ScopedStyleEngine, installWorkerBrowserParityApis } =
	await import(pathToFileURL(bundlePath).href);

describe('Wave 12: ScopedCSS initial/UA defaults and getClientRects', () => {
	test('getComputedStyle returns CSS initial values for unset layout/box properties', () => {
		const doc = new VirtualDocument('https://example.com');
		const div = doc.createElement('div');
		doc.appendChild(div);

		const engine = new ScopedStyleEngine('w12-initial');
		const cs = engine.getComputedStyle(div);

		assert.equal(cs.getPropertyValue('direction'), 'ltr');
		assert.equal(cs.getPropertyValue('writing-mode'), 'horizontal-tb');
		assert.equal(cs.getPropertyValue('position'), 'static');
		assert.equal(cs.getPropertyValue('visibility'), 'visible');
		assert.equal(cs.getPropertyValue('opacity'), '1');
		assert.equal(cs.getPropertyValue('overflow'), 'visible');
		assert.equal(cs.getPropertyValue('overflow-x'), 'visible');
		assert.equal(cs.getPropertyValue('overflow-y'), 'visible');
		assert.equal(cs.getPropertyValue('box-sizing'), 'content-box');
		for (const side of ['top', 'right', 'bottom', 'left']) {
			assert.equal(cs.getPropertyValue(`margin-${side}`), '0px');
			assert.equal(cs.getPropertyValue(`padding-${side}`), '0px');
			assert.equal(cs.getPropertyValue(`border-${side}-width`), '0px');
			assert.equal(cs.getPropertyValue(`border-${side}-style`), 'none');
			assert.equal(cs.getPropertyValue(side), 'auto');
		}
		assert.equal(
			Number.isNaN(parseFloat(cs.getPropertyValue('margin-top'))),
			false,
		);
		assert.equal(parseFloat(cs.getPropertyValue('margin-top')), 0);
		assert.equal(cs.getPropertyValue('z-index'), 'auto');
		assert.equal(cs.getPropertyValue('transform'), 'none');
		assert.equal(cs.getPropertyValue('float'), 'none');
		assert.equal(cs.getPropertyValue('clear'), 'none');
		assert.equal(cs.getPropertyValue('text-align'), 'start');
		assert.equal(cs.getPropertyValue('pointer-events'), 'auto');

		// Unknown / prototype property names must still return ''
		assert.equal(cs.getPropertyValue('background'), '');
		assert.equal(cs.getPropertyValue('constructor'), '');
		assert.equal(cs.getPropertyValue('toString'), '');
	});

	test('writing-mode inherits from ancestor elements', () => {
		const doc = new VirtualDocument('https://example.com');
		const parent = doc.createElement('div');
		parent.setAttribute('style', 'writing-mode: vertical-rl');
		const child = doc.createElement('span');
		parent.appendChild(child);
		doc.appendChild(parent);

		const engine = new ScopedStyleEngine('w12-writing-mode');
		assert.equal(
			engine.getComputedStyle(parent).getPropertyValue('writing-mode'),
			'vertical-rl',
		);
		assert.equal(
			engine.getComputedStyle(child).getPropertyValue('writing-mode'),
			'vertical-rl',
		);
	});

	test('getComputedStyle returns tag-based UA default display values', () => {
		const doc = new VirtualDocument('https://example.com');
		const engine = new ScopedStyleEngine('w12-display');

		const cases = [
			['script', 'none'],
			['style', 'none'],
			['head', 'none'],
			['meta', 'none'],
			['link', 'none'],
			['title', 'none'],
			['template', 'none'],
			['span', 'inline'],
			['a', 'inline'],
			['div', 'block'],
			['p', 'block'],
			['section', 'block'],
			['h1', 'block'],
			['button', 'inline-block'],
			['input', 'inline-block'],
			['select', 'inline-block'],
			['textarea', 'inline-block'],
			['img', 'inline-block'],
			['table', 'table'],
			['tr', 'table-row'],
			['td', 'table-cell'],
			['th', 'table-cell'],
		];

		for (const [tag, expected] of cases) {
			const el = doc.createElement(tag);
			doc.appendChild(el);
			assert.equal(
				engine.getComputedStyle(el).getPropertyValue('display'),
				expected,
				`Expected default display for <${tag}> to be ${expected}`,
			);
		}
	});

	test('author CSS and inline styles override initial and UA defaults', () => {
		const doc = new VirtualDocument('https://example.com');
		const el = doc.createElement('div');
		el.setAttribute('class', 'popup');
		el.setAttribute('style', 'margin-top: 12px; opacity: 0.5');
		doc.appendChild(el);

		const engine = new ScopedStyleEngine('w12-override');
		engine.addStylesheet(`
			.popup {
				display: flex;
				position: fixed;
				direction: rtl;
				margin-top: 4px;
				margin-left: 8px;
				z-index: 99;
				visibility: hidden;
			}
		`);

		const cs = engine.getComputedStyle(el);
		assert.equal(cs.getPropertyValue('display'), 'flex');
		assert.equal(cs.getPropertyValue('position'), 'fixed');
		assert.equal(cs.getPropertyValue('direction'), 'rtl');
		assert.equal(cs.getPropertyValue('margin-top'), '12px');
		assert.equal(cs.getPropertyValue('margin-left'), '8px');
		assert.equal(cs.getPropertyValue('margin-right'), '0px');
		assert.equal(cs.getPropertyValue('opacity'), '0.5');
		assert.equal(cs.getPropertyValue('z-index'), '99');
		assert.equal(cs.getPropertyValue('visibility'), 'hidden');
	});

	test('Element.prototype.getClientRects returns DOMRectList-like object and respects isConnected and display:none', () => {
		function MockNode() {}
		function MockElement() {}
		Object.setPrototypeOf(MockElement.prototype, MockNode.prototype);
		const target = {
			Node: MockNode,
			Element: MockElement,
			HTMLElement: class MockHTMLElement extends MockElement {},
		};
		installWorkerBrowserParityApis({
			target,
			nodeProto: MockNode.prototype,
			elementProto: MockElement.prototype,
		});

		const sampleRect = { x: 10, y: 20, width: 100, height: 40 };
		const prevGcs = globalThis.getComputedStyle;
		try {
			// Connected, visible element
			const visibleEl = Object.assign(new MockElement(), {
				isConnected: true,
				getBoundingClientRect: () => sampleRect,
			});
			globalThis.getComputedStyle = () => ({ display: 'block' });
			const rects = visibleEl.getClientRects();
			assert.equal(rects.length, 1);
			assert.equal(rects[0], sampleRect);
			assert.equal(typeof rects.item, 'function');
			assert.equal(
				Object.prototype.propertyIsEnumerable.call(rects, 'item'),
				false,
			);
			assert.equal(rects.item(0), sampleRect);
			assert.equal(rects.item(1), null);
			assert.equal(rects.item(-1), null);

			// Disconnected element
			const disconnectedEl = Object.assign(new MockElement(), {
				isConnected: false,
				getBoundingClientRect: () => sampleRect,
			});
			const discRects = disconnectedEl.getClientRects();
			assert.equal(discRects.length, 0);
			assert.equal(discRects.item(0), null);

			// display: none element via globalThis.getComputedStyle
			const hiddenEl = Object.assign(new MockElement(), {
				isConnected: true,
				getBoundingClientRect: () => sampleRect,
			});
			globalThis.getComputedStyle = () => ({ display: 'none' });
			const hiddenRects = hiddenEl.getClientRects();
			assert.equal(hiddenRects.length, 0);
			assert.equal(hiddenRects.item(0), null);

			// display: none element via ownerDocument.defaultView.getComputedStyle
			delete globalThis.getComputedStyle;
			const hiddenViewEl = Object.assign(new MockElement(), {
				isConnected: true,
				ownerDocument: {
					defaultView: {
						getComputedStyle: () => ({ display: 'none' }),
					},
				},
				getBoundingClientRect: () => sampleRect,
			});
			const hiddenViewRects = hiddenViewEl.getClientRects();
			assert.equal(hiddenViewRects.length, 0);
			assert.equal(hiddenViewRects.item(0), null);
		} finally {
			if (prevGcs === undefined) delete globalThis.getComputedStyle;
			else globalThis.getComputedStyle = prevGcs;
		}
	});
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				VirtualSVGElement,
				createHtmlElementForTag,
			} from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, VirtualSVGElement, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualSVGElement behavioral', () => {
	test('reflects namespaceURI, tabIndex, nonce, autofocus, and ownerSVGElement', () => {
		const doc = new VirtualDocument();
		const svg = createHtmlElementForTag(doc, 'svg');
		const g = createHtmlElementForTag(doc, 'g');
		const rect = createHtmlElementForTag(doc, 'rect');
		assert.equal(svg instanceof VirtualSVGElement, true);
		assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');

		svg.appendChild(g);
		g.appendChild(rect);
		assert.equal(svg.ownerSVGElement, null);
		assert.equal(rect.ownerSVGElement, svg);
		assert.equal(rect.viewportElement, svg);

		assert.equal(rect.tabIndex, -1);
		rect.tabIndex = 3.9;
		assert.equal(rect.tabIndex, 3);
		rect.tabIndex = NaN;
		assert.equal(rect.tabIndex, 0);

		rect.nonce = 'abc123';
		rect.autofocus = true;
		assert.equal(rect.nonce, 'abc123');
		assert.equal(rect.autofocus, true);
		rect.autofocus = false;
		assert.equal(rect.autofocus, false);
	});

	test('focus() transitions active element and dispatches blur/focusout/focus/focusin', () => {
		const doc = new VirtualDocument();
		const a = createHtmlElementForTag(doc, 'rect');
		const b = createHtmlElementForTag(doc, 'circle');
		const log = [];

		for (const evName of ['focus', 'focusin', 'blur', 'focusout']) {
			a.addEventListener(evName, () => log.push(`a:${evName}`));
			b.addEventListener(evName, () => log.push(`b:${evName}`));
		}

		a.focus();
		assert.deepEqual(log, ['a:focus', 'a:focusin']);

		b.focus();
		assert.deepEqual(log, [
			'a:focus',
			'a:focusin',
			'a:blur',
			'a:focusout',
			'b:focus',
			'b:focusin',
		]);
	});
});

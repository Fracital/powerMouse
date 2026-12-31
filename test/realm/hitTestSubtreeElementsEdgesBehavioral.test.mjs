import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts hitTestSubtreeElements edges behavioral', () => {
	test('elementsFromPoint orders reverse tree order, skips non-visual subtrees, and descends through pointer-events/visibility', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const body = doc.createElement('body');
		html.append(head, body);
		doc.appendChild(html);

		const setRect = (el, left, top, width, height) => {
			el.style.left = `${left}px`;
			el.style.top = `${top}px`;
			el.style.width = `${width}px`;
			el.style.height = `${height}px`;
		};

		// Metadata tags inside head and display:none subtrees are skipped entirely.
		const metaChild = doc.createElement('div');
		setRect(metaChild, 0, 0, 100, 100);
		head.appendChild(metaChild);

		const hiddenBox = doc.createElement('div');
		hiddenBox.style.display = 'none';
		setRect(hiddenBox, 0, 0, 100, 100);
		const hiddenChild = doc.createElement('span');
		setRect(hiddenChild, 0, 0, 100, 100);
		hiddenBox.appendChild(hiddenChild);
		body.appendChild(hiddenBox);

		// First sibling hit.
		const first = doc.createElement('div');
		first.id = 'first';
		setRect(first, 0, 0, 100, 100);
		body.appendChild(first);

		// pointer-events:none wrapper is excluded, but its visible child is hit.
		const passThrough = doc.createElement('div');
		passThrough.style.pointerEvents = 'none';
		setRect(passThrough, 0, 0, 100, 100);
		const innerPe = doc.createElement('div');
		innerPe.id = 'inner-pe';
		innerPe.style.pointerEvents = 'auto';
		setRect(innerPe, 0, 0, 100, 100);
		passThrough.appendChild(innerPe);
		body.appendChild(passThrough);

		// visibility:hidden wrapper is excluded, but its descendant is hit.
		const visWrap = doc.createElement('div');
		visWrap.style.visibility = 'hidden';
		setRect(visWrap, 0, 0, 100, 100);
		const innerVis = doc.createElement('div');
		innerVis.id = 'inner-vis';
		innerVis.style.visibility = 'visible';
		setRect(innerVis, 0, 0, 100, 100);
		visWrap.appendChild(innerVis);
		body.appendChild(visWrap);

		// Zero-width element is ignored.
		const zero = doc.createElement('div');
		setRect(zero, 0, 0, 0, 100);
		body.appendChild(zero);

		// Half-open rect bounds: right/bottom edges are excluded.
		assert.deepEqual(
			doc.elementsFromPoint(50, 50).map((el) => el.id),
			['inner-vis', 'inner-pe', 'first'],
		);
		assert.deepEqual(doc.elementsFromPoint(100, 50), []);
		assert.deepEqual(doc.elementsFromPoint(50, 100), []);
		assert.equal(doc.elementFromPoint(0, 0), innerVis);
	});
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualDocumentTimeline,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, VirtualDocumentTimeline } = mod;

describe('src/vdom/VirtualDOM.ts VirtualDocument activeElement, timeline, and hit-test behavioral', () => {
	test('retargets activeElement out of nested shadow roots to the outermost light host', () => {
		const doc = new VirtualDocument();
		assert.equal(doc.activeElement, null);
		assert.equal(doc.timeline instanceof VirtualDocumentTimeline, true);
		assert.equal(doc.timeline, doc.timeline);
		assert.deepEqual(doc.getAnimations(), []);

		const html = doc.createElement('html');
		doc.appendChild(html);
		assert.equal(doc.activeElement, html);

		const body = doc.createElement('body');
		html.appendChild(body);
		assert.equal(doc.activeElement, body);

		const outerHost = doc.createElement('div');
		body.appendChild(outerHost);
		const outerShadow = outerHost.attachShadow({ mode: 'open' });
		const innerHost = doc.createElement('section');
		outerShadow.appendChild(innerHost);
		const innerShadow = innerHost.attachShadow({ mode: 'open' });
		const input = doc.createElement('input');
		innerShadow.appendChild(input);

		doc._setActiveElement(input);
		assert.equal(doc.activeElement, outerHost);
		assert.equal(outerShadow.activeElement, innerHost);
		assert.equal(innerShadow.activeElement, input);

		doc._setActiveElement(null);
		assert.equal(doc.activeElement, body);
	});

	test('guards non-finite coordinates and empty documents in elementsFromPoint/elementFromPoint', () => {
		const doc = new VirtualDocument();
		assert.deepEqual(doc.elementsFromPoint(0, 0), []);
		assert.equal(doc.elementFromPoint(0, 0), null);

		const html = doc.createElement('html');
		doc.appendChild(html);
		assert.deepEqual(doc.elementsFromPoint(Number.NaN, 10), []);
		assert.deepEqual(doc.elementsFromPoint(10, Number.POSITIVE_INFINITY), []);
		assert.equal(doc.elementFromPoint(Number.NEGATIVE_INFINITY, 0), null);
	});
});

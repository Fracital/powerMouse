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

describe('src/vdom/mdnHtmlElements.ts VirtualSVGElement blur and cloneNode behavioral', () => {
	test('blur() clears active element and notifies _onFocusChange; repeated focus/blur are no-ops', () => {
		const doc = new VirtualDocument();
		const focusCalls = [];
		doc._onFocusChange = (id, focused) => focusCalls.push([id, focused]);

		const rect = createHtmlElementForTag(doc, 'rect');
		const log = [];
		for (const ev of ['focus', 'focusin', 'blur', 'focusout']) {
			rect.addEventListener(ev, () => log.push(ev));
		}

		// Blur when not active is a no-op.
		rect.blur();
		assert.deepEqual(log, []);
		assert.deepEqual(focusCalls, []);

		rect.focus();
		rect.focus();
		assert.deepEqual(log, ['focus', 'focusin']);
		assert.deepEqual(focusCalls, [[rect.nodeId, true]]);

		rect.blur();
		rect.blur();
		assert.deepEqual(log, ['focus', 'focusin', 'blur', 'focusout']);
		assert.deepEqual(focusCalls, [
			[rect.nodeId, true],
			[rect.nodeId, false],
		]);
		assert.equal(doc._vdomActiveElement, null);
	});

	test('cloneNode copies attributes and respects deep flag', () => {
		const doc = new VirtualDocument();
		const g = createHtmlElementForTag(doc, 'g');
		g.setAttribute('id', 'layer-1');
		g.setAttribute('transform', 'translate(10, 20)');
		const circle = createHtmlElementForTag(doc, 'circle');
		circle.setAttribute('r', '5');
		g.appendChild(circle);

		const shallow = g.cloneNode(false);
		assert.equal(shallow instanceof VirtualSVGElement, true);
		assert.notEqual(shallow, g);
		assert.equal(shallow.getAttribute('id'), 'layer-1');
		assert.equal(shallow.getAttribute('transform'), 'translate(10, 20)');
		assert.equal(shallow.children.length, 0);

		const deep = g.cloneNode(true);
		assert.equal(deep.children.length, 1);
		assert.notEqual(deep.children[0], circle);
		assert.equal(deep.children[0].localName, 'circle');
		assert.equal(deep.children[0].getAttribute('r'), '5');
	});
});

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

describe('src/vdom/VirtualDOM.ts declarative shadow DOM hydration and adoptedStyleSheets no-ops behavioral', () => {
	test('attachShadow hydrates matching declarative shadow root once and rejects mode mismatch or repeat', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open', _declarative: true });
		sr.appendChild(doc.createElement('span'));

		assert.throws(() => host.attachShadow({ mode: 'invalid' }), TypeError);
		assert.throws(
			() => host.attachShadow({ mode: 'closed' }),
			(err) => err?.name === 'NotSupportedError',
		);

		const hydrated = host.attachShadow({ mode: 'open' });
		assert.equal(hydrated, sr);
		assert.equal(hydrated._declarative, false);
		assert.equal(hydrated.childNodes.length, 0);

		assert.throws(
			() => host.attachShadow({ mode: 'open' }),
			(err) => err?.name === 'NotSupportedError',
		);
	});

	test('adoptedStyleSheets proxy ignores no-op mutations and notifies on real changes', () => {
		const doc = new VirtualDocument();
		let notifications = 0;
		doc._onShadowAdoptedStyleSheetsChange = () => {
			notifications++;
		};

		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		const sheetA = { id: 'a' };
		const sheetB = { id: 'b' };

		// Empty mutators are no-ops.
		sr.adoptedStyleSheets.push();
		sr.adoptedStyleSheets.unshift();
		sr.adoptedStyleSheets.pop();
		sr.adoptedStyleSheets.shift();
		sr.adoptedStyleSheets.length = 0;
		assert.equal(notifications, 0);

		sr.adoptedStyleSheets.push(sheetA);
		assert.equal(notifications, 1);

		// Assigning the same value at an existing index is a no-op.
		sr.adoptedStyleSheets[0] = sheetA;
		assert.equal(notifications, 1);

		sr.adoptedStyleSheets[0] = sheetB;
		assert.equal(notifications, 2);

		delete sr.adoptedStyleSheets[0];
		assert.equal(notifications, 3);
	});
});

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

describe('src/vdom/VirtualDOM.ts VirtualShadowRoot adoptedStyleSheets Proxy behavioral', () => {
	test('notifies only on real mutations via mutators, index set, length, and delete', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });

		let notifications = 0;
		doc._notifyShadowAdoptedStyleSheetsChange = () => {
			notifications += 1;
		};

		const sheetA = { id: 'a' };
		const sheetB = { id: 'b' };

		// Empty mutator calls do not notify.
		sr.adoptedStyleSheets.push();
		sr.adoptedStyleSheets.unshift();
		sr.adoptedStyleSheets.pop();
		sr.adoptedStyleSheets.shift();
		assert.equal(notifications, 0);

		sr.adoptedStyleSheets.push(sheetA);
		assert.equal(notifications, 1);
		assert.deepEqual(sr.adoptedStyleSheets, [sheetA]);

		// Setting the same object reference at an existing index does not notify.
		sr.adoptedStyleSheets[0] = sheetA;
		assert.equal(notifications, 1);

		sr.adoptedStyleSheets[0] = sheetB;
		assert.equal(notifications, 2);

		// Assigning unchanged length does not notify.
		sr.adoptedStyleSheets.length = 1;
		assert.equal(notifications, 2);

		delete sr.adoptedStyleSheets[0];
		assert.equal(notifications, 3);
		delete sr.adoptedStyleSheets[0];
		assert.equal(notifications, 3);

		sr.adoptedStyleSheets.length = 0;
		assert.equal(notifications, 4);
		assert.equal(sr.adoptedStyleSheets.length, 0);
	});
});

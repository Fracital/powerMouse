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

describe('src/vdom/VirtualDOM.ts getElementsByTagName cache and cap behavioral', () => {
	test('supports case-insensitive lookup, wildcard, defensive copies, invalidation, and 256-entry cache cap', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		const s1 = doc.createElement('span');
		const s2 = doc.createElement('SPAN');
		const em = doc.createElement('em');
		s1.appendChild(em);
		root.append(s1, s2);
		doc.appendChild(root);

		const spans = doc.getElementsByTagName('SpAn');
		assert.deepEqual(spans, [s1, s2]);
		spans.pop();
		assert.equal(doc.getElementsByTagName('span').length, 2);

		assert.deepEqual(root.getElementsByTagName('*'), [s1, em, s2]);
		assert.deepEqual(doc.getElementsByTagName('*'), [root, s1, em, s2]);

		// Adding a new element invalidates the cache.
		const s3 = doc.createElement('span');
		root.appendChild(s3);
		assert.deepEqual(doc.getElementsByTagName('span'), [s1, s2, s3]);

		// Querying > 256 distinct tags caps _tagQueryCache at 256 while returning accurate results.
		for (let i = 0; i < 270; i++) {
			assert.deepEqual(doc.getElementsByTagName(`x-missing-${i}`), []);
		}
		assert.equal(doc._tagQueryCache.size, 256);
	});
});

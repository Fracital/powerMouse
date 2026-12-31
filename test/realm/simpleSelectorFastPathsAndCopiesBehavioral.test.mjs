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

describe('src/vdom/VirtualDOM.ts simple selector fast paths and cache copies behavioral', () => {
	test('querySelector/querySelectorAll handle #id, .class, mixed-case tag, *, and cache isolation', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		root.id = 'dup';
		const innerDup = doc.createElement('span');
		innerDup.id = 'dup';
		innerDup.className = 'hit';
		const custom = doc.createElement('my-card');
		custom.className = 'hit';
		root.append(innerDup, custom);
		doc.appendChild(root);

		// Document #id fast path returns both duplicates as a defensive copy.
		const docDups = doc.querySelectorAll('#dup');
		assert.deepEqual(docDups, [root, innerDup]);
		docDups.pop();
		assert.equal(doc.querySelectorAll('#dup').length, 2);

		// Element #id fast path excludes root itself.
		assert.equal(root.querySelector('#dup'), innerDup);
		assert.deepEqual(root.querySelectorAll('#dup'), [innerDup]);

		// Document .class and case-insensitive tag fast paths return defensive copies.
		const hits = doc.querySelectorAll('.hit');
		assert.deepEqual(hits, [innerDup, custom]);
		hits.length = 0;
		assert.equal(doc.querySelectorAll('.hit').length, 2);

		assert.equal(doc.querySelector('SPAN'), innerDup);
		assert.deepEqual(doc.querySelectorAll('MY-CARD'), [custom]);

		// Universal selector '*' matches descendants in tree order and excludes root.
		assert.deepEqual(root.querySelectorAll('*'), [innerDup, custom]);
		assert.deepEqual(doc.querySelectorAll('*'), [root, innerDup, custom]);

		// Non-simple selectors still work through parser fallback.
		assert.equal(doc.querySelector('#dup.hit'), innerDup);
		assert.deepEqual(doc.querySelectorAll('div > my-card'), [custom]);
	});

	test('detached and shadow-root #id queries fall back to local subtree search', () => {
		const doc = new VirtualDocument();
		const detached = doc.createElement('section');
		const dChild = doc.createElement('p');
		dChild.id = 'local';
		detached.appendChild(dChild);
		assert.equal(detached.querySelector('#local'), dChild);
		assert.deepEqual(detached.querySelectorAll('#local'), [dChild]);

		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		const sChild = doc.createElement('em');
		sChild.id = 'shadow-id';
		sr.appendChild(sChild);
		doc.appendChild(host);

		assert.equal(doc.querySelector('#shadow-id'), null);
		assert.equal(sr.querySelector('#shadow-id'), sChild);
		assert.deepEqual(sr.querySelectorAll('#shadow-id'), [sChild]);
	});
});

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

describe('src/vdom/VirtualDOM.ts class query cache and SVG className copy behavioral', () => {
	test('getElementsByClassName normalizes multi-class keys, isolates copies, and caps cache at 256', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		const both = doc.createElement('span');
		both.setAttribute('class', 'alpha beta');
		const onlyAlpha = doc.createElement('span');
		onlyAlpha.setAttribute('class', 'alpha');
		root.append(both, onlyAlpha);
		doc.appendChild(root);

		assert.deepEqual(doc.getElementsByClassName('   '), []);
		assert.equal(doc._classQueryCache.size, 0);

		const res1 = doc.getElementsByClassName('  alpha   beta\t');
		assert.deepEqual(res1, [both]);
		res1.pop();
		assert.deepEqual(doc.getElementsByClassName('alpha beta'), [both]);
		assert.equal(doc._classQueryCache.size, 1);

		for (let i = 0; i < 270; i++) {
			assert.deepEqual(doc.getElementsByClassName(`missing-${i}`), []);
		}
		assert.equal(doc._classQueryCache.size, 256);
	});

	test('assigning SVGAnimatedString to SVGElement.className copies baseVal and caches wrapper', () => {
		const doc = new VirtualDocument();
		const svg1 = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
		const svg2 = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');

		svg1.className = 'icon large';
		assert.equal(svg1.className, svg1.className);
		assert.equal(svg1.className.baseVal, 'icon large');

		svg2.className = svg1.className;
		assert.equal(svg2.getAttribute('class'), 'icon large');
		assert.equal(svg2.className.baseVal, 'icon large');

		svg2.className = null;
		assert.equal(svg2.getAttribute('class'), '');
	});
});

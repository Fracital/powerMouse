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

describe('src/vdom/VirtualDOM.ts VirtualElement geometry fallbacks behavioral', () => {
	test('uses frameElement viewport geometry before window innerWidth/innerHeight on documentElement', () => {
		const parentDoc = new VirtualDocument();
		const iframe = parentDoc.createElement('iframe');
		parentDoc.geometryReader = (id) =>
			id === iframe.nodeId
				? {
						x: 0,
						y: 0,
						width: 320.4,
						height: 180.6,
						clientWidth: 318.6,
						clientHeight: 178.4,
					}
				: null;

		const childDoc = new VirtualDocument();
		const html = childDoc.createElement('html');
		childDoc.appendChild(html);
		childDoc._setWindowIntegration(null, {
			innerWidth: 1280,
			innerHeight: 720,
			frameElement: iframe,
		});

		assert.equal(html.clientWidth, 319);
		assert.equal(html.clientHeight, 178);
		assert.equal(html.scrollWidth, 319);
		assert.equal(html.scrollHeight, 178);

		// Without frameElement, falls back to window innerWidth/innerHeight.
		childDoc._setWindowIntegration(null, {
			innerWidth: 1024.4,
			innerHeight: 768.6,
		});
		assert.equal(html.clientWidth, 1024);
		assert.equal(html.clientHeight, 769);
	});

	test('derives getBoundingClientRect edges and rounds offset/scroll metrics', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		doc.geometryReader = (id) =>
			id === el.nodeId
				? {
						x: 10.4,
						y: 20.6,
						width: 100.2,
						height: 50.8,
					}
				: null;

		assert.deepEqual(el.getBoundingClientRect(), {
			x: 10.4,
			y: 20.6,
			width: 100.2,
			height: 50.8,
			top: 20.6,
			left: 10.4,
			right: 10.4 + 100.2,
			bottom: 20.6 + 50.8,
		});
		assert.equal(el.offsetWidth, 100);
		assert.equal(el.offsetHeight, 51);
		assert.equal(el.offsetLeft, 10);
		assert.equal(el.offsetTop, 21);
		assert.equal(el.scrollWidth, 100);
		assert.equal(el.scrollHeight, 51);
	});
});

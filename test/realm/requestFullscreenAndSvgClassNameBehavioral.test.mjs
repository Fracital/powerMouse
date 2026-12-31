import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualSVGAnimatedString,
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

const { VirtualDocument, VirtualSVGAnimatedString } = mod;

describe('src/vdom/VirtualDOM.ts requestFullscreen and SVG className behavioral', () => {
	test('requestFullscreen dispatches bubbling fullscreenchange or delegates to _onRequestFullscreen', async () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		const target = doc.createElement('video');
		host.appendChild(target);
		doc.appendChild(host);

		const seen = [];
		host.addEventListener('fullscreenchange', (ev) => {
			seen.push({ bubbles: ev.bubbles, composed: ev.composed });
		});

		await target.requestFullscreen();
		assert.equal(doc._fullscreenElement, target);
		assert.deepEqual(seen, [{ bubbles: true, composed: true }]);

		let delegated = null;
		doc._onRequestFullscreen = (el, opts) => {
			delegated = { el, opts };
			return Promise.resolve();
		};
		await target.requestFullscreen({ navigationUI: 'hide' });
		assert.equal(seen.length, 1);
		assert.deepEqual(delegated, {
			el: target,
			opts: { navigationUI: 'hide' },
		});
	});

	test('className returns cached SVGAnimatedString on SVG elements and plain string on HTML', () => {
		const doc = new VirtualDocument();
		const div = doc.createElement('div');
		assert.equal(div.className, '');
		div.className = 'card';
		assert.equal(div.className, 'card');
		div.className = null;
		assert.equal(div.className, '');

		const svgA = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
		const svgB = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
		const clsA = svgA.className;
		assert.equal(clsA instanceof VirtualSVGAnimatedString, true);
		assert.equal(svgA.className, clsA);

		clsA.baseVal = 'icon active';
		assert.equal(svgA.getAttribute('class'), 'icon active');
		assert.equal(clsA.animVal, 'icon active');
		assert.equal(clsA.toString(), 'icon active');

		svgB.className = clsA;
		assert.equal(svgB.getAttribute('class'), 'icon active');
	});
});

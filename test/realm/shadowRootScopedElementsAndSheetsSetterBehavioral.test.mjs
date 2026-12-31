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

describe('src/vdom/VirtualDOM.ts VirtualShadowRoot scoped element accessors and adoptedStyleSheets setter behavioral', () => {
	test('adoptedStyleSheets setter accepts iterables, keeps Proxy identity, and notifies hook', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		const proxyRef = sr.adoptedStyleSheets;

		let notices = 0;
		doc.setShadowAdoptedStyleSheetsHook(() => {
			notices += 1;
		});

		const s1 = { id: 1 };
		const s2 = { id: 2 };
		sr.adoptedStyleSheets = new Set([s1, s2]);
		assert.equal(sr.adoptedStyleSheets, proxyRef);
		assert.deepEqual(sr.adoptedStyleSheets, [s1, s2]);
		assert.equal(notices, 1);

		sr.adoptedStyleSheets = null;
		assert.equal(sr.adoptedStyleSheets.length, 0);
		assert.equal(notices, 2);
	});

	test('scopes fullscreenElement, pointerLockElement, activeElement, and getElementById to the shadow tree', () => {
		const doc = new VirtualDocument();
		const lightEl = doc.createElement('div');
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		const inside = doc.createElement('button');
		inside.id = 'target';
		const nestedHost = doc.createElement('section');
		const nestedSr = nestedHost.attachShadow({ mode: 'open' });
		const deepInput = doc.createElement('input');
		nestedSr.appendChild(deepInput);
		sr.appendChild(inside);
		sr.appendChild(nestedHost);
		doc.appendChild(lightEl);
		doc.appendChild(host);

		assert.equal(sr.pictureInPictureElement, null);
		assert.deepEqual(sr.styleSheets, []);
		assert.equal(sr.getElementById(''), null);
		assert.equal(sr.getElementById('target'), inside);
		assert.equal(nestedSr.getElementById('target'), null);

		doc._fullscreenElement = lightEl;
		doc._pointerLockElement = lightEl;
		assert.equal(sr.fullscreenElement, null);
		assert.equal(sr.pointerLockElement, null);

		doc._fullscreenElement = inside;
		doc._pointerLockElement = inside;
		assert.equal(sr.fullscreenElement, inside);
		assert.equal(sr.pointerLockElement, inside);

		doc._setActiveElement(lightEl);
		assert.equal(sr.activeElement, null);
		doc._setActiveElement(deepInput);
		assert.equal(sr.activeElement, nestedHost);
		assert.equal(nestedSr.activeElement, deepInput);
	});
});

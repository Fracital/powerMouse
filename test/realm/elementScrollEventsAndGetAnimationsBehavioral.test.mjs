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

describe('src/vdom/VirtualDOM.ts VirtualElement scroll events and getAnimations behavioral', () => {
	test('scrollTop/scrollLeft sync body to documentElement, coalesce scroll events, and notify _onScrollTo', async () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const scrollCalls = [];
		doc._onScrollTo = (id, left, top) => scrollCalls.push([id, left, top]);
		let docScrolls = 0;
		doc.addEventListener('scroll', (ev) => {
			assert.equal(ev.bubbles, true);
			docScrolls += 1;
		});

		body.scrollTop = 25;
		body.scrollTop = 50;
		body.scrollLeft = 10;
		assert.equal(html.scrollTop, 50);
		assert.equal(html.scrollLeft, 10);
		assert.deepEqual(scrollCalls, [
			[body.nodeId, undefined, 25],
			[body.nodeId, undefined, 50],
			[body.nodeId, 10, undefined],
		]);

		await new Promise((resolve) => queueMicrotask(resolve));
		assert.equal(docScrolls, 1);

		// Non-root scroll dispatches non-bubbling scroll on the element itself.
		const panel = doc.createElement('div');
		body.appendChild(panel);
		let panelScrolls = 0;
		panel.addEventListener('scroll', (ev) => {
			assert.equal(ev.bubbles, false);
			panelScrolls += 1;
		});
		panel.scrollTop = 12;
		await new Promise((resolve) => queueMicrotask(resolve));
		assert.equal(panelScrolls, 1);
		assert.equal(docScrolls, 1);
	});

	test('animate assigns id and getAnimations excludes idle animations and honors subtree option', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const child = doc.createElement('span');
		parent.appendChild(child);

		const a1 = parent.animate([{ opacity: 0 }, { opacity: 1 }], {
			id: 'fade-in',
			duration: 0,
		});
		const a2 = child.animate([{ opacity: 1 }, { opacity: 0 }], {
			id: 'child-fade',
			duration: 1000,
		});
		assert.equal(a1.id, 'fade-in');
		assert.equal(a2.id, 'child-fade');
		assert.deepEqual(parent.getAnimations(), [a1]);
		assert.deepEqual(parent.getAnimations({ subtree: true }), [a1, a2]);

		a2.cancel();
		assert.equal(a2.playState, 'idle');
		assert.deepEqual(parent.getAnimations({ subtree: true }), [a1]);
	});
});

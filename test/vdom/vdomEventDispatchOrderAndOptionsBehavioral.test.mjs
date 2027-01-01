import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument, VirtualEvent } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, VirtualEvent } = mod;

function makeTree() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const outer = doc.createElement('div');
	const inner = doc.createElement('button');
	outer.appendChild(inner);
	body.appendChild(outer);
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body, outer, inner };
}

describe('src/vdom/VirtualDOM.ts EventTarget dispatch semantics', () => {
	test('dispatches in capture, target, and bubble order', () => {
		const { outer, inner } = makeTree();
		const log = [];

		outer.addEventListener('click', () => log.push('outer:capture'), true);
		outer.addEventListener('click', () => log.push('outer:bubble'));
		inner.addEventListener('click', () => log.push('inner:capture'), true);
		inner.addEventListener('click', () => log.push('inner:bubble'));

		inner.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.deepEqual(log, [
			'outer:capture',
			'inner:capture',
			'inner:bubble',
			'outer:bubble',
		]);
	});

	test('distinguishes stopPropagation from stopImmediatePropagation', () => {
		const { outer, inner } = makeTree();
		const log = [];

		inner.addEventListener('custom', (e) => {
			log.push('inner:1');
			e.stopPropagation();
		});
		inner.addEventListener('custom', () => log.push('inner:2'));
		outer.addEventListener('custom', () => log.push('outer:bubble'));

		inner.dispatchEvent(new VirtualEvent('custom', { bubbles: true }));
		assert.deepEqual(log, ['inner:1', 'inner:2']);

		const log2 = [];
		const { outer: outer2, inner: inner2 } = makeTree();
		inner2.addEventListener('custom', (e) => {
			log2.push('inner:1');
			e.stopImmediatePropagation();
		});
		inner2.addEventListener('custom', () => log2.push('inner:2'));
		outer2.addEventListener('custom', () => log2.push('outer:bubble'));

		inner2.dispatchEvent(new VirtualEvent('custom', { bubbles: true }));
		assert.deepEqual(log2, ['inner:1']);
	});

	test('removes once listeners after first call and ignores preventDefault on passive listeners', () => {
		const { inner } = makeTree();
		let onceCount = 0;
		inner.addEventListener('ping', () => onceCount++, { once: true });

		inner.dispatchEvent(new VirtualEvent('ping'));
		inner.dispatchEvent(new VirtualEvent('ping'));
		assert.equal(onceCount, 1);

		let passiveCalled = false;
		inner.addEventListener(
			'wheel',
			(e) => {
				passiveCalled = true;
				e.preventDefault();
			},
			{ passive: true },
		);

		const ev = new VirtualEvent('wheel', { cancelable: true });
		const allowed = inner.dispatchEvent(ev);
		assert.equal(passiveCalled, true);
		assert.equal(ev.defaultPrevented, false);
		assert.equal(allowed, true);
	});
});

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

describe('src/vdom/VirtualDOM.ts focus/blur repeat and _suppressHostFocusSync behavioral', () => {
	test('repeat focus syncs host without events, blur ignores inactive element, and suppress skips host hook', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const a = doc.createElement('input');
		const b = doc.createElement('input');
		body.append(a, b);
		html.appendChild(body);
		doc.appendChild(html);

		const hostCalls = [];
		const events = [];
		doc._onFocusChange = (id, focused) => hostCalls.push({ id, focused });
		for (const [name, el] of [
			['a', a],
			['b', b],
		]) {
			for (const type of ['focus', 'focusin', 'blur', 'focusout']) {
				el.addEventListener(type, () => events.push(`${name}:${type}`));
			}
		}

		// Blur on inactive element is a no-op.
		a.blur();
		assert.deepEqual(hostCalls, []);
		assert.deepEqual(events, []);

		// First focus emits events and notifies host.
		a.focus();
		assert.equal(doc.activeElement, a);
		assert.deepEqual(hostCalls, [{ id: a.nodeId, focused: true }]);
		assert.deepEqual(events, ['a:focus', 'a:focusin']);

		// Repeat focus on active element notifies host without re-emitting events.
		a.focus();
		assert.deepEqual(hostCalls, [
			{ id: a.nodeId, focused: true },
			{ id: a.nodeId, focused: true },
		]);
		assert.deepEqual(events, ['a:focus', 'a:focusin']);

		// Suppressing host focus sync updates activeElement and events without _onFocusChange.
		doc._suppressHostFocusSync = true;
		b.focus();
		assert.equal(doc.activeElement, b);
		assert.equal(hostCalls.length, 2);
		assert.deepEqual(events, [
			'a:focus',
			'a:focusin',
			'a:blur',
			'a:focusout',
			'b:focus',
			'b:focusin',
		]);

		b.blur();
		assert.equal(doc.activeElement, body);
		assert.equal(hostCalls.length, 2);
		assert.deepEqual(events.slice(-2), ['b:blur', 'b:focusout']);
	});
});

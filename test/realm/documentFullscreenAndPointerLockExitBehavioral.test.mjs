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

describe('src/vdom/VirtualDOM.ts document fullscreen and pointer lock exit behavioral', () => {
	test('exitPointerLock clears state, emits non-bubbling pointerlockchange, and delegates to hook', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const target = doc.createElement('canvas');
		body.appendChild(target);

		const docEvents = [];
		const targetEvents = [];
		doc.addEventListener('pointerlockchange', (e) => {
			docEvents.push({
				target: e.target,
				bubbles: e.bubbles,
				cancelable: e.cancelable,
			});
		});
		target.addEventListener('pointerlockchange', (e) => {
			targetEvents.push(e);
		});

		// No-op when nothing holds pointer lock.
		doc.exitPointerLock();
		assert.equal(doc.pointerLockElement, null);
		assert.equal(docEvents.length, 0);

		target.requestPointerLock();
		assert.equal(doc.pointerLockElement, target);
		docEvents.length = 0;

		doc.exitPointerLock();
		assert.equal(doc.pointerLockElement, null);
		assert.deepEqual(docEvents, [
			{ target: doc, bubbles: false, cancelable: false },
		]);
		assert.equal(targetEvents.length, 0);

		// Calling exitPointerLock again is a no-op.
		doc.exitPointerLock();
		assert.equal(docEvents.length, 1);

		// When _onExitPointerLock hook is installed, exitPointerLock delegates to it.
		target.requestPointerLock();
		docEvents.length = 0;
		let hookCalls = 0;
		doc._onExitPointerLock = () => {
			hookCalls++;
		};
		doc.exitPointerLock();
		assert.equal(hookCalls, 1);
		assert.equal(doc.pointerLockElement, target);
		assert.equal(docEvents.length, 0);
	});

	test('fullscreenEnabled is true and exitFullscreen clears state, bubbles composed event, and delegates to hook', async () => {
		const doc = new VirtualDocument();
		assert.equal(doc.fullscreenEnabled, true);

		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const target = doc.createElement('div');
		body.appendChild(target);

		const targetEvents = [];
		const docEvents = [];
		target.addEventListener('fullscreenchange', (e) => {
			targetEvents.push({
				target: e.target,
				bubbles: e.bubbles,
				cancelable: e.cancelable,
				composed: e.composed,
			});
		});
		doc.addEventListener('fullscreenchange', (e) => {
			docEvents.push({
				target: e.target,
				bubbles: e.bubbles,
				cancelable: e.cancelable,
				composed: e.composed,
			});
		});

		// No-op when nothing is fullscreen.
		const emptyResult = await doc.exitFullscreen();
		assert.equal(emptyResult, undefined);
		assert.equal(doc.fullscreenElement, null);
		assert.equal(targetEvents.length, 0);
		assert.equal(docEvents.length, 0);

		await target.requestFullscreen();
		assert.equal(doc.fullscreenElement, target);
		targetEvents.length = 0;
		docEvents.length = 0;

		const exitResult = await doc.exitFullscreen();
		assert.equal(exitResult, undefined);
		assert.equal(doc.fullscreenElement, null);
		assert.deepEqual(targetEvents, [
			{ target, bubbles: true, cancelable: false, composed: true },
		]);
		assert.deepEqual(docEvents, [
			{ target, bubbles: true, cancelable: false, composed: true },
		]);

		// When _onExitFullscreen hook is installed, exitFullscreen returns its promise.
		await target.requestFullscreen();
		targetEvents.length = 0;
		docEvents.length = 0;
		let hookCalls = 0;
		const sentinel = Promise.resolve('from-hook');
		doc._onExitFullscreen = () => {
			hookCalls++;
			return sentinel;
		};
		const ret = doc.exitFullscreen();
		assert.equal(ret, sentinel);
		assert.equal(hookCalls, 1);
		assert.equal(doc.fullscreenElement, target);
		assert.equal(targetEvents.length, 0);
		assert.equal(docEvents.length, 0);
	});
});

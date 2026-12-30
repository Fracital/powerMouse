import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadFrameBridge() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualFrameProxy,
			} from './src/vdom/FrameBridge.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

const flushMicrotasks = () => new Promise((resolve) => queueMicrotask(resolve));

describe('src/vdom/FrameBridge.ts VirtualFrameProxy behavioral', () => {
	test('maintains parent/top/child hierarchy and enforces targetOrigin on postMessage', async () => {
		const { VirtualFrameProxy } = await loadFrameBridge();
		const received = [];

		const root = new VirtualFrameProxy({
			frameId: 'root',
			origin: 'https://app.example',
			localOrigin: 'https://app.example',
		});
		const child = new VirtualFrameProxy({
			frameId: 'child',
			origin: 'https://child.example',
			localOrigin: 'https://app.example',
			onLocalDispatch: (msg) => received.push({ target: 'child', msg }),
		});
		const sameOriginChild = new VirtualFrameProxy({
			frameId: 'same',
			origin: 'https://app.example',
			localOrigin: 'https://app.example',
			onLocalDispatch: (msg) => received.push({ target: 'same', msg }),
		});

		root.addChild(child);
		child.addChild(sameOriginChild);

		assert.equal(root.self, root);
		assert.equal(root.window, root);
		assert.equal(root.parent, root);
		assert.equal(root.top, root);
		assert.equal(child.parent, root);
		assert.equal(sameOriginChild.top, root);
		assert.equal(root.length, 1);
		assert.equal(root.frames[0], child);

		// Target origin mismatch is silently dropped.
		child.postMessage('drop-origin', 'https://other.example');
		child.postMessage('drop-same', '/');
		child.postMessage('ok-exact', 'https://child.example');
		child.postMessage('ok-star', '*');
		sameOriginChild.postMessage('ok-same', '/');

		await flushMicrotasks();
		await flushMicrotasks();

		assert.deepEqual(received, [
			{ target: 'child', msg: 'ok-exact' },
			{ target: 'child', msg: 'ok-star' },
			{ target: 'same', msg: 'ok-same' },
		]);

		// Dispose cascades to children and detaches from parent.
		child.dispose();
		assert.equal(child.closed, true);
		assert.equal(sameOriginChild.closed, true);
		assert.equal(root.length, 0);
	});
});

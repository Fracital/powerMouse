import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFrameBridge() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/FrameBridge.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('createVirtualWindowHierarchy manages nested frames, recursive removal, and disposal', async () => {
	const { createVirtualWindowHierarchy } = await loadFrameBridge();

	const tree = createVirtualWindowHierarchy({
		frameId: 'top',
		origin: 'https://parent.test',
		children: [
			{
				frameId: 'child-a',
				origin: 'https://child.test',
			},
		],
	});

	assert.equal(tree.top.frameId, 'top');
	assert.equal(tree.framesById.size, 2);
	const childA = tree.getFrame('child-a');
	assert.ok(childA);
	assert.equal(childA.parent, tree.top);

	const grand = tree.addChild('child-a', {
		frameId: 'grand-1',
		origin: 'https://grand.test',
	});
	assert.equal(grand.parent, childA);
	assert.equal(tree.framesById.size, 3);
	assert.equal(tree.getFrame('missing'), null);

	// Recursive removal clears descendants too.
	assert.equal(tree.removeFrame('missing'), false);
	assert.equal(tree.removeFrame('child-a'), true);
	assert.equal(tree.getFrame('child-a'), null);
	assert.equal(tree.getFrame('grand-1'), null);
	assert.equal(tree.framesById.size, 1);

	assert.throws(
		() => tree.addChild('missing', { frameId: 'x', origin: 'https://x.test' }),
		/does not exist/,
	);
	assert.throws(
		() => tree.addChild('top', { frameId: 'top', origin: 'https://dup.test' }),
		/already exists/,
	);

	tree.dispose();
	assert.equal(tree.framesById.size, 0);
});

test('VirtualFrameProxy enforces targetOrigin validation, local dispatch, and post-close no-op', async () => {
	const { VirtualFrameProxy } = await loadFrameBridge();

	const localMsgs = [];
	const same = new VirtualFrameProxy({
		frameId: 'same',
		origin: 'https://app.test/page',
		localOrigin: 'https://app.test',
		onLocalDispatch: (msg) => localMsgs.push(msg),
	});

	assert.throws(() => same.postMessage('x', ''), SyntaxError);
	assert.throws(() => same.postMessage('x', ':::bad'), SyntaxError);
	assert.throws(() => same.postMessage('x', 'about:blank'), SyntaxError);

	same.postMessage('star', '*');
	same.postMessage('slash', '/');
	same.postMessage('exact', 'https://app.test/other');
	same.postMessage('drop', 'https://evil.test');
	await Promise.resolve();
	assert.deepEqual(localMsgs, ['star', 'slash', 'exact']);

	same.close();
	same.postMessage('after-close', '*');
	await Promise.resolve();
	assert.deepEqual(localMsgs, ['star', 'slash', 'exact']);

	const crossMsgs = [];
	const cross = new VirtualFrameProxy({
		frameId: 'cross',
		origin: 'https://other.test',
		localOrigin: 'https://app.test',
		onLocalDispatch: (msg) => crossMsgs.push(msg),
	});
	cross.postMessage('slash-blocked', '/');
	cross.postMessage('star-ok', '*');
	await Promise.resolve();
	assert.deepEqual(crossMsgs, ['star-ok']);
});

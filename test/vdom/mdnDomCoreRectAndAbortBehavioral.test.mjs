import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDOMException,
					VirtualDOMRectReadOnly,
					VirtualDOMRect,
					VirtualAbortController,
					VirtualAbortSignal,
					VirtualNodeList,
					VirtualHTMLCollection,
				} from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('mdnDomCore DOMException and DOMRect classes compute bounds and legacy codes', async () => {
	const { VirtualDOMException, VirtualDOMRectReadOnly, VirtualDOMRect } =
		await loadModule();

	const err = new VirtualDOMException('bad state', 'InvalidStateError');
	assert.equal(err.name, 'InvalidStateError');
	assert.equal(err.message, 'bad state');
	assert.equal(err.code, 11);

	const neg = new VirtualDOMRectReadOnly(10, 20, -5, -8);
	assert.equal(neg.left, 5);
	assert.equal(neg.right, 10);
	assert.equal(neg.top, 12);
	assert.equal(neg.bottom, 20);
	assert.deepEqual(neg.toJSON(), {
		x: 10,
		y: 20,
		width: -5,
		height: -8,
		top: 12,
		right: 10,
		bottom: 20,
		left: 5,
	});

	const rect = new VirtualDOMRect(1, 2, 30, 40);
	rect.x = 10;
	rect.width = 50;
	assert.equal(rect.left, 10);
	assert.equal(rect.right, 60);
});

test('mdnDomCore AbortController, NodeList, and HTMLCollection behaviors', async () => {
	const {
		VirtualAbortController,
		VirtualAbortSignal,
		VirtualNodeList,
		VirtualHTMLCollection,
	} = await loadModule();

	const ac = new VirtualAbortController();
	assert.equal(ac.signal.aborted, false);
	ac.signal.throwIfAborted();

	let fired = 0;
	ac.signal.addEventListener('abort', () => fired++);
	ac.abort('stop');
	ac.abort('again');
	assert.equal(ac.signal.aborted, true);
	assert.equal(ac.signal.reason, 'stop');
	assert.equal(fired, 1);
	assert.throws(
		() => ac.signal.throwIfAborted(),
		(e) => e === 'stop',
	);

	const pre = VirtualAbortSignal.abort('done');
	assert.equal(pre.aborted, true);
	assert.equal(pre.reason, 'done');

	const nl = new VirtualNodeList(['a', 'b']);
	assert.equal(nl.length, 2);
	assert.equal(nl.item(1), 'b');
	assert.equal(nl.item(9), null);
	assert.deepEqual([...nl.values()], ['a', 'b']);

	const col = new VirtualHTMLCollection([
		{
			id: 'one',
			tagName: 'DIV',
			getAttribute: (k) => (k === 'id' ? 'one' : null),
		},
		{
			id: 'two',
			name: 'second',
			tagName: 'INPUT',
			getAttribute: (k) =>
				k === 'id' ? 'two' : k === 'name' ? 'second' : null,
		},
	]);
	assert.equal(col.length, 2);
	assert.equal(col.namedItem('one').tagName, 'DIV');
	assert.equal(col.namedItem('second').tagName, 'INPUT');
	assert.equal(col.namedItem('missing'), null);
});

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadFrameBridge() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/FrameBridge.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadFrameBridge();

function makePortPair() {
	const listenersA = new Set();
	const listenersB = new Set();
	const portA = {
		postMessage(msg) {
			for (const l of listenersB) l({ data: msg });
		},
		addEventListener(type, fn) {
			if (type === 'message') listenersA.add(fn);
		},
		removeEventListener(type, fn) {
			if (type === 'message') listenersA.delete(fn);
		},
		start() {},
		close() {
			listenersA.clear();
		},
	};
	const portB = {
		postMessage(msg) {
			for (const l of listenersA) l({ data: msg });
		},
		addEventListener(type, fn) {
			if (type === 'message') listenersB.add(fn);
		},
		removeEventListener(type, fn) {
			if (type === 'message') listenersB.delete(fn);
		},
		start() {},
		close() {
			listenersB.clear();
		},
	};
	return [portA, portB];
}

test('FrameBridge attaches ports, routes postMessage with origin enforcement, and disposes cleanly', () => {
	const [parentPort, childPort] = makePortPair();
	const receivedParent = [];
	const receivedChild = [];

	const parentRouter = new api.FrameMessageRouter({
		localFrameId: 'top',
		localOrigin: 'https://parent.test',
	});
	const childRouter = new api.FrameMessageRouter({
		localFrameId: 'child',
		localOrigin: 'https://child.test',
	});
	const childProxy = parentRouter.attachPort(
		'child',
		'https://child.test',
		parentPort,
	);
	const parentProxy = childRouter.attachPort(
		'top',
		'https://parent.test',
		childPort,
	);

	assert.equal(parentRouter.peerCount, 1);
	assert.equal(childRouter.peerCount, 1);

	const unsubParent = parentRouter.onMessage((ev) => receivedParent.push(ev));
	childRouter.onMessage((ev) => receivedChild.push(ev));

	childProxy.postMessage({ hello: 1 }, 'https://child.test');
	childProxy.postMessage({ dropped: true }, 'https://other.test');
	parentProxy.postMessage({ reply: 2 }, '*');

	assert.equal(receivedChild.length, 1);
	assert.deepEqual(receivedChild[0].data, { hello: 1 });
	assert.equal(receivedChild[0].origin, 'https://parent.test');
	assert.equal(receivedParent.length, 1);
	assert.deepEqual(receivedParent[0].data, { reply: 2 });
	assert.equal(receivedParent[0].origin, 'https://child.test');

	unsubParent();
	parentProxy.postMessage({ afterUnsub: true }, '*');
	assert.equal(receivedParent.length, 1);

	parentRouter.dispose();
	childRouter.dispose();
	assert.equal(parentRouter.isDisposed, true);
	assert.equal(parentRouter.peerCount, 0);
});

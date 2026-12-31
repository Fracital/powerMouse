import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					CDPBridge,
					CDPProtocolError,
					CDP_ERROR_CODES,
				} from './src/devtools/CDPBridge.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('CDPBridge attachMessagePort supports DOM events, Node events, closeOnDetach, and rejects invalid ports', async () => {
	const bridge = new mod.CDPBridge();
	bridge.registerDomain('Echo', {
		ping: (params) => ({ pong: params?.v }),
	});

	// DOM-style MessagePort
	const domPosted = [];
	const domListeners = new Map();
	let domStarted = 0;
	let domClosed = 0;
	const domPort = {
		postMessage: (m) => domPosted.push(m),
		start: () => domStarted++,
		close: () => domClosed++,
		addEventListener: (type, fn) => domListeners.set(type, fn),
		removeEventListener: (type) => domListeners.delete(type),
	};
	const detachDom = bridge.attachMessagePort(domPort, { closeOnDetach: true });
	assert.equal(domStarted, 1);
	domListeners.get('message')({
		data: { id: 1, method: 'Echo.ping', params: { v: 'dom' } },
	});
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(domPosted[0].result.pong, 'dom');
	detachDom();
	assert.equal(domListeners.size, 0);
	assert.equal(domClosed, 1);

	// Node-style MessagePort
	const nodePosted = [];
	const nodeListeners = new Map();
	let nodeStarted = 0;
	const nodePort = {
		postMessage: (m) => nodePosted.push(m),
		start: () => nodeStarted++,
		on: (type, fn) => nodeListeners.set(type, fn),
		off: (type) => nodeListeners.delete(type),
	};
	const detachNode = bridge.attachMessagePort(nodePort);
	assert.equal(nodeStarted, 1);
	nodeListeners.get('message')({
		id: 2,
		method: 'Echo.ping',
		params: { v: 'node' },
	});
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(nodePosted[0].result.pong, 'node');
	detachNode();
	assert.equal(nodeListeners.size, 0);

	// Invalid port throws CDPProtocolError(INVALID_PARAMS)
	assert.throws(
		() => bridge.attachMessagePort({ postMessage() {} }),
		(err) =>
			err instanceof mod.CDPProtocolError &&
			err.code === mod.CDP_ERROR_CODES.INVALID_PARAMS,
	);
});

test('CDPBridge attachWebSocket skips closed sockets, auto-detaches on close, supports Node events, and rejects invalid sockets', async () => {
	const bridge = new mod.CDPBridge();
	bridge.registerDomain('Ping', {
		hi: () => ({ ok: true }),
	});

	// Already CLOSED (readyState 3) returns no-op
	const noop = bridge.attachWebSocket({ readyState: 3, send() {} });
	assert.equal(typeof noop, 'function');
	noop();

	// DOM-style WebSocket
	const sent = [];
	const domListeners = new Map();
	const ws = {
		readyState: 1,
		send: (raw) => sent.push(JSON.parse(raw)),
		addEventListener: (type, fn) => domListeners.set(type, fn),
		removeEventListener: (type) => domListeners.delete(type),
	};
	bridge.attachWebSocket(ws);
	domListeners.get('message')({
		data: JSON.stringify({ id: 10, method: 'Ping.hi' }),
	});
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(sent.length, 1);
	assert.equal(sent[0].result.ok, true);

	// readyState !== 1 skips send
	ws.readyState = 0;
	bridge.emitEvent('Ping.test', { n: 1 });
	assert.equal(sent.length, 1);

	// close event detaches listeners
	domListeners.get('close')();
	assert.equal(domListeners.size, 0);

	// Node-style WebSocket
	const nodeSent = [];
	const nodeListeners = new Map();
	const nodeWs = {
		readyState: 1,
		send: (raw) => nodeSent.push(JSON.parse(raw)),
		on: (type, fn) => nodeListeners.set(type, fn),
		off: (type) => nodeListeners.delete(type),
	};
	const detachNode = bridge.attachWebSocket(nodeWs);
	nodeListeners.get('message')(JSON.stringify({ id: 11, method: 'Ping.hi' }));
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(nodeSent[0].result.ok, true);
	detachNode();
	assert.equal(nodeListeners.size, 0);

	// Invalid socket throws CDPProtocolError(INVALID_PARAMS)
	assert.throws(
		() => bridge.attachWebSocket({ readyState: 1, send() {} }),
		(err) =>
			err instanceof mod.CDPProtocolError &&
			err.code === mod.CDP_ERROR_CODES.INVALID_PARAMS,
	);
});

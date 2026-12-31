import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					WidgetPostMessageRelay,
					WIDGET_BRIDGE_KIND,
				} from './src/vdom/workerWidgetBridge.ts';
				export {
					createVirtualMessageChannel,
				} from './src/realm/mdnIndexedDbAndWorkers.ts';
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

test('WidgetPostMessageRelay relays postMessage with transferred MessageChannel ports between two endpoints', async () => {
	const {
		WidgetPostMessageRelay,
		WIDGET_BRIDGE_KIND,
		createVirtualMessageChannel,
	} = await loadModule();

	const parentOut = [];
	const childOut = [];
	const parentRelay = new WidgetPostMessageRelay({
		ownerId: 'parent',
		sendEnvelope: (env) => parentOut.push(env),
	});
	const childRelay = new WidgetPostMessageRelay({
		ownerId: 'child',
		sendEnvelope: (env) => childOut.push(env),
	});

	const ch = createVirtualMessageChannel();
	parentRelay.sendFramePostMessage({
		direction: 'parent-to-child',
		nodeId: 10,
		message: { cmd: 'init' },
		sourceOrigin: 'https://host.test',
		targetOriginOrOptions: 'https://widget.test',
		transfer: [ch.port2],
	});

	assert.equal(parentOut.length, 1);
	const env = parentOut[0];
	assert.equal(env.kind, WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE);
	assert.equal(env.portIds.length, 1);

	// Origin mismatch rejects delivery
	const rejected = childRelay.receiveFramePostMessage(
		env,
		'https://other.test',
	);
	assert.equal(rejected.deliver, false);
	assert.equal(rejected.ports.length, 0);

	// Matching origin delivers payload and materialized VirtualMessagePort
	const received = childRelay.receiveFramePostMessage(
		env,
		'https://widget.test',
	);
	assert.equal(received.deliver, true);
	assert.deepEqual(received.data, { cmd: 'init' });
	assert.equal(received.origin, 'https://host.test');
	assert.equal(received.ports.length, 1);

	// Sending a message from child's transferred port relays back to parent's port1
	const parentReceived = [];
	ch.port1.onmessage = (ev) => parentReceived.push(ev.data);
	ch.port1.start();

	const childPort = received.ports[0];
	childPort.postMessage({ reply: 42 });
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(childOut.length, 1);
	assert.equal(childOut[0].kind, WIDGET_BRIDGE_KIND.PORT_MESSAGE);
	assert.equal(parentRelay.handlePortEnvelope(childOut[0]), true);
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(parentReceived, [{ reply: 42 }]);

	// PORT_CLOSE tears down the bridged port so subsequent messages return false
	const closeEnv = {
		kind: WIDGET_BRIDGE_KIND.PORT_CLOSE,
		type: WIDGET_BRIDGE_KIND.PORT_CLOSE,
		direction: 'child-to-parent',
		nodeId: 10,
		portId: env.portIds[0],
	};
	assert.equal(parentRelay.handlePortEnvelope(closeEnv), true);
	assert.equal(parentRelay.handlePortEnvelope(childOut[0]), false);

	// dispose() silences further send/receive
	parentRelay.dispose();
	childRelay.dispose();
	assert.equal(
		childRelay.receiveFramePostMessage(env, 'https://widget.test').deliver,
		false,
	);
	assert.equal(parentRelay.handlePortEnvelope(closeEnv), false);
});

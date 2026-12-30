import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					normalizeOrigin,
					parsePostMessageArgs,
					matchesTargetOrigin,
					safeCloneWidgetPayload,
					preserveUrlFragment,
					normalizeDimensionAttr,
					isWidgetBridgeEnvelope,
					WIDGET_BRIDGE_KIND,
				} from './src/vdom/workerWidgetBridge.ts';
				export {
					filterHoistableFontFaces,
					resolveMaxHighPriorityImageFetches,
				} from './src/vdom/ViewportHost.ts';
				export {
					WS_HANDOFF_OP_PING,
					WS_HANDOFF_OP_PONG,
					encodeHandoffWireFrame,
					HandoffWireStreamDecoder,
				} from './src/vdom/wsHandoff.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('workerWidgetBridge helpers handle origins, postMessage args, fragments, dimensions, cloning, and envelopes', async () => {
	const {
		normalizeOrigin,
		parsePostMessageArgs,
		matchesTargetOrigin,
		safeCloneWidgetPayload,
		preserveUrlFragment,
		normalizeDimensionAttr,
		isWidgetBridgeEnvelope,
		WIDGET_BRIDGE_KIND,
	} = await loadModules();

	assert.equal(
		normalizeOrigin('https://EXAMPLE.test/path'),
		'https://example.test',
	);
	assert.equal(normalizeOrigin('not a url'), 'null');

	assert.equal(
		matchesTargetOrigin('*', 'https://a.test', 'https://b.test'),
		true,
	);
	assert.equal(
		matchesTargetOrigin('https://b.test', 'https://a.test', 'https://b.test'),
		true,
	);
	assert.equal(
		matchesTargetOrigin('https://c.test', 'https://a.test', 'https://b.test'),
		false,
	);
	assert.equal(
		matchesTargetOrigin('/', 'https://a.test', 'https://a.test'),
		true,
	);

	const parsedPos = parsePostMessageArgs('https://a.test', []);
	assert.equal(parsedPos.targetOrigin, 'https://a.test');

	const parsedObj = parsePostMessageArgs({ targetOrigin: 'https://b.test' });
	assert.equal(parsedObj.targetOrigin, 'https://b.test');

	assert.equal(
		preserveUrlFragment('https://a.test/p#sec', 'https://a.test/p?x=1'),
		'https://a.test/p?x=1#sec',
	);

	assert.equal(normalizeDimensionAttr('300'), '300px');
	assert.equal(normalizeDimensionAttr('100%'), '100%');
	assert.equal(normalizeDimensionAttr(''), null);

	const cyclic = { a: 1 };
	cyclic.self = cyclic;
	assert.doesNotThrow(() => safeCloneWidgetPayload(cyclic));

	assert.equal(isWidgetBridgeEnvelope(null), false);
	assert.equal(isWidgetBridgeEnvelope({ kind: 'nope' }), false);
	assert.equal(
		isWidgetBridgeEnvelope({
			kind: WIDGET_BRIDGE_KIND.FRAME_POST_MESSAGE,
			direction: 'host-to-worker',
			data: 'ok',
			targetOrigin: '*',
			sourceOrigin: 'https://a.test',
		}),
		true,
	);
});

test('ViewportHost helpers and wsHandoff 1-byte stream decoding behave cleanly', async () => {
	const {
		filterHoistableFontFaces,
		resolveMaxHighPriorityImageFetches,
		WS_HANDOFF_OP_PING,
		WS_HANDOFF_OP_PONG,
		encodeHandoffWireFrame,
		HandoffWireStreamDecoder,
	} = await loadModules();

	const maxImg = resolveMaxHighPriorityImageFetches();
	assert.ok(Number.isInteger(maxImg) && maxImg >= 1);

	const filtered = filterHoistableFontFaces(
		'@font-face { font-family: "A"; src: url("a.woff2"); }',
		new Set(),
	);
	assert.equal(typeof filtered, 'string');

	const ping = new Uint8Array(
		encodeHandoffWireFrame(WS_HANDOFF_OP_PING, new Uint8Array([9, 8])),
	);
	const pong = new Uint8Array(
		encodeHandoffWireFrame(WS_HANDOFF_OP_PONG, new Uint8Array([7])),
	);
	const buf = new Uint8Array(ping.length + pong.length);
	buf.set(ping, 0);
	buf.set(pong, ping.length);

	const dec = new HandoffWireStreamDecoder();
	const frames = [];
	for (let i = 0; i < buf.length; i++) {
		frames.push(...dec.push(buf.subarray(i, i + 1)));
	}
	assert.equal(frames.length, 2);
	assert.equal(frames[0].opcode, WS_HANDOFF_OP_PING);
	assert.deepEqual(Array.from(frames[0].payload), [9, 8]);
	assert.equal(frames[1].opcode, WS_HANDOFF_OP_PONG);
	assert.deepEqual(Array.from(frames[1].payload), [7]);
});

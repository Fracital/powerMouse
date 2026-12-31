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

test('CDPBridge resolves target-scoped handlers over root, validates Target params, and routes emitTargetEvent', async () => {
	const bridge = new mod.CDPBridge();
	const events = [];
	bridge.onEvent((ev) => events.push(ev));

	bridge.registerDomain('Custom', {
		who: () => ({ scope: 'root' }),
	});
	bridge.registerTarget({
		targetId: 't1',
		type: 'page',
		title: 'One',
		url: 'https://one.test/',
	});
	bridge.registerDomain(
		'Custom',
		{
			who: () => ({ scope: 'target-1' }),
		},
		't1',
	);

	// Root dispatch uses root domain handler
	const rootResp = await bridge.dispatch({ id: 1, method: 'Custom.who' });
	assert.deepEqual(rootResp.result, { scope: 'root' });

	// Attached session dispatch uses target domain handler
	const attachResp = await bridge.dispatch({
		id: 2,
		method: 'Target.attachToTarget',
		params: { targetId: 't1' },
	});
	const sessionId = attachResp.result.sessionId;
	const targetResp = await bridge.dispatch({
		id: 3,
		sessionId,
		method: 'Custom.who',
	});
	assert.deepEqual(targetResp.result, { scope: 'target-1' });

	// emitTargetEvent delivers to attached session or fallbackSessionId
	bridge.emitTargetEvent('t1', 'Custom.tick', { n: 1 });
	bridge.emitTargetEvent(undefined, 'Custom.tick', { n: 2 }, 'fallback-s');
	const ticks = events.filter((e) => e.method === 'Custom.tick');
	assert.deepEqual(
		ticks.map((e) => [e.sessionId, e.params.n]),
		[
			[sessionId, 1],
			['fallback-s', 2],
		],
	);

	// Target param validation errors
	const badAttach = await bridge.dispatch({
		id: 4,
		method: 'Target.attachToTarget',
		params: {},
	});
	assert.equal(badAttach.error.code, mod.CDP_ERROR_CODES.INVALID_PARAMS);

	const badDetach = await bridge.dispatch({
		id: 5,
		method: 'Target.detachFromTarget',
		params: {},
	});
	assert.equal(badDetach.error.code, mod.CDP_ERROR_CODES.INVALID_PARAMS);

	const missingDetach = await bridge.dispatch({
		id: 6,
		method: 'Target.detachFromTarget',
		params: { sessionId: 'no-such-session' },
	});
	assert.equal(missingDetach.error.code, mod.CDP_ERROR_CODES.SESSION_NOT_FOUND);
});

test('CDPBridge dispose tears down transports and domains safely and rejects further calls with BRIDGE_DISPOSED', () => {
	const bridge = new mod.CDPBridge();
	const tornDown = [];

	bridge.registerDomain('RootD', {
		methods: { a: () => ({}) },
		dispose() {
			tornDown.push('root');
			throw new Error('root teardown boom');
		},
	});
	bridge.registerTarget({ targetId: 't2', type: 'page' });
	bridge.registerDomain(
		'TargetD',
		{
			methods: { b: () => ({}) },
			dispose() {
				tornDown.push('target');
			},
		},
		't2',
	);

	let closed = 0;
	bridge.attachTransport({
		send() {},
		onMessage: () => () => {
			tornDown.push('unlisten');
		},
		close: () => {
			closed++;
		},
	});

	bridge.dispose();
	bridge.dispose(); // idempotent second call
	assert.equal(closed, 1);
	assert.deepEqual(tornDown, ['unlisten', 'target', 'root']);

	for (const fn of [
		() => bridge.registerDomain('After', { x: () => ({}) }),
		() => bridge.attachMessagePort({ postMessage() {} }),
		() => bridge.attachWebSocket({ readyState: 1, send() {} }),
	]) {
		assert.throws(
			fn,
			(err) =>
				err instanceof mod.CDPProtocolError &&
				err.code === mod.CDP_ERROR_CODES.BRIDGE_DISPOSED,
		);
	}
});

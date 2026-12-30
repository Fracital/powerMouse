import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadExtensionsDomain() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { CDPBridge, CDP_ERROR_CODES } from './src/devtools/CDPBridge.ts';
				export { registerExtensionsDomain } from './src/devtools/domains/extensions.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('Extensions domain caps background logs, serializes eval values, validates params, and disposes', async () => {
	const { CDPBridge, CDP_ERROR_CODES, registerExtensionsDomain } =
		await loadExtensionsDomain();
	const bridge = new CDPBridge();
	const extId = 'a'.repeat(32);
	let unsubscribed = 0;

	const reg = registerExtensionsDomain(
		bridge,
		{
			list: () => [{ id: extId, name: 'Demo', enabled: true, hasAction: true }],
			setEnabled: () => true,
			reload: () => ({ reloaded: true, version: '2.0' }),
			evaluateInRealm: (_id, expr) => {
				if (expr === 'undef') return undefined;
				if (expr === 'nil') return null;
				if (expr === 'big') return 42n;
				if (expr === 'fn') return function hi() {};
				if (expr === 'circ') {
					const o = {};
					o.self = o;
					return o;
				}
				return { ok: true };
			},
			subscribe: () => () => {
				unsubscribed++;
			},
		},
		{ maxLogsPerExtension: 2 },
	);

	await bridge.handleRawMessage(
		JSON.stringify({ id: 1, method: 'Extensions.enable' }),
	);
	for (let i = 1; i <= 3; i++) {
		reg.notifyEvent({
			type: 'backgroundLog',
			entry: {
				extensionId: extId,
				level: 'warn',
				source: 'background',
				message: `m${i}`,
				timestamp: i,
			},
		});
	}
	const logs = await bridge.handleRawMessage(
		JSON.stringify({
			id: 2,
			method: 'Extensions.getBackgroundLogs',
			params: { extensionId: extId },
		}),
	);
	assert.deepEqual(
		logs.result.logs.map((e) => e.message),
		['m2', 'm3'],
	);

	const evalCase = async (expression) => {
		const res = await bridge.handleRawMessage(
			JSON.stringify({
				id: 3,
				method: 'Extensions.evaluateInExtensionRealm',
				params: { extensionId: extId, expression, returnByValue: true },
			}),
		);
		return res.result.result;
	};
	assert.equal((await evalCase('undef')).type, 'undefined');
	assert.equal((await evalCase('nil')).subtype, 'null');
	assert.equal((await evalCase('big')).unserializableValue, '42n');
	assert.equal((await evalCase('fn')).type, 'function');
	assert.equal((await evalCase('circ')).description, '[object Object]');
	assert.deepEqual((await evalCase('ok')).value, { ok: true });

	const bad = await bridge.handleRawMessage(
		JSON.stringify({
			id: 4,
			method: 'Extensions.setEnabled',
			params: { extensionId: '', enabled: 'nope' },
		}),
	);
	assert.equal(bad.error.code, CDP_ERROR_CODES.INVALID_PARAMS);

	reg.dispose();
	assert.equal(unsubscribed, 1);
	bridge.dispose();
});

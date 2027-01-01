import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const bridgeSrc = fs.readFileSync(
	path.resolve('src/vdom/WorkerDomBridge.ts'),
	'utf8',
);
const btoaStart = bridgeSrc.indexOf('function fallbackBtoa(');
const btoaEnd = bridgeSrc.indexOf('\nconst BRIDGE_WS_GLOBAL_RE =');
assert.ok(btoaStart >= 0 && btoaEnd > btoaStart, 'fallbackBtoa not found');

const bridgeBuilt = esbuild.buildSync({
	stdin: {
		contents: `
			import { encodeBase64 } from './src/base64.ts';
			function createBridgeDOMException(message: string, name: string): Error {
				const err = new Error(message);
				err.name = name;
				return err;
			}
			${bridgeSrc.slice(btoaStart, btoaEnd)}
			export { fallbackBtoa };
		`,
		resolveDir: path.resolve('.'),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { fallbackBtoa } = await import(
	`data:text/javascript;base64,${Buffer.from(bridgeBuilt.outputFiles[0].text).toString('base64')}`
);

const isoBuilt = esbuild.buildSync({
	entryPoints: [path.resolve('src/isolation.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { allowDelegates } = await import(
	`data:text/javascript;base64,${Buffer.from(isoBuilt.outputFiles[0].text).toString('base64')}`
);

test('WorkerDomBridge fallbackBtoa encodes Latin-1 accurately and rejects > 0xff', () => {
	for (const s of [
		'',
		'a',
		'ab',
		'abc',
		'Hello\u00ffWorld',
		'0123456789'.repeat(60),
	]) {
		assert.equal(fallbackBtoa(s), btoa(s));
	}
	assert.throws(
		() => fallbackBtoa('hi\u0100'),
		(err) => err.name === 'InvalidCharacterError',
	);
});

test('isolation allowDelegates handles missing, miss, and mixed-case cross-origin-isolated', () => {
	assert.deepEqual(allowDelegates(null, 'https://a.test'), {
		delegates: 'self',
		origins: [],
	});
	assert.deepEqual(
		allowDelegates('camera; microphone; geolocation', 'https://a.test'),
		{ delegates: 'self', origins: [] },
	);
	assert.deepEqual(
		allowDelegates('camera; CROSS-ORIGIN-ISOLATED *', 'https://a.test'),
		{ delegates: 'any', origins: [] },
	);
	assert.deepEqual(
		allowDelegates("Cross-Origin-Isolated 'src'", 'https://a.test'),
		{ delegates: 'none', origins: ['https://a.test'] },
	);
	assert.deepEqual(
		allowDelegates("cross-origin-isolated 'none'", 'https://a.test'),
		{ delegates: 'none', origins: [] },
	);
});

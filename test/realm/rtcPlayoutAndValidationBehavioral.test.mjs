import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('rtc/playout handles push, dedup, take, gaps, and clock-jump reset', () => {
	const { Playout } = loadTs('src/rtc/playout.ts');
	const discarded = [];
	const playout = new Playout({
		rate: 48,
		initialMs: 40,
		discard: (v) => discarded.push(v),
	});

	assert.equal(playout.take(), null);
	playout.push(0, 960, 'f0', 0);
	playout.push(0, 960, 'f0-dup', 1);
	playout.push(960, 960, 'f1', 20);
	playout.push(1920, 960, 'f2', 40);

	assert.equal(playout.take(), 'f0');
	assert.equal(playout.take(), 'f1');
	assert.equal(playout.take(), 'f2');
	assert.equal(playout.take(), null);
	assert.equal(playout.stats.played, 3);
	assert.ok(discarded.includes('f0-dup'));

	// Jump > 10s resets the held clock.
	playout.push(48 * 20000, 960, 'after-jump', 20000);
	assert.equal(playout.take(), 'after-jump');
});

async function loadRtcValidation() {
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/inject/rtcValidation.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'rtc-snap-stub',
				setup(build) {
					build.onResolve({ filter: /^\.\/dom\/rtcStackGlobals$/ }, () => ({
						path: 'rtc-globals',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export const isArray = globalThis.Array.isArray;
							export const ownIterable = (a) => a[globalThis.Symbol.iterator]();
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const mod = { exports: {} };
	new Function(
		'require',
		'module',
		'exports',
		'ownIterable',
		result.outputFiles[0].text,
	)(require, mod, mod.exports, (a) => a[Symbol.iterator]());
	return mod.exports;
}

test('rtcValidation utf8Length and configuration validate WebIDL and ICE servers', async () => {
	const { Refusal, configuration, utf8Length } = await loadRtcValidation();

	for (const s of ['', 'abc', 'café', '日本語', '😀', '\ud800']) {
		assert.equal(utf8Length(s), Buffer.byteLength(s, 'utf8'));
	}

	const valid = configuration(
		{
			iceCandidatePoolSize: 255,
			bundlePolicy: 'max-bundle',
			iceServers: [{ urls: 'stun:stun.example.test:3478' }],
		},
		false,
		() => 1,
	);
	assert.equal(valid.iceCandidatePoolSize, 255);
	assert.equal(valid.bundlePolicy, 'max-bundle');
	assert.deepEqual(valid.iceServers[0].urls, ['stun:stun.example.test:3478']);

	assert.deepEqual(configuration(null, false, () => 1).iceServers, []);
	assert.deepEqual(configuration(undefined, false, () => 1).iceServers, []);

	assert.throws(() => configuration('bad', false, () => 1), Refusal);
	assert.throws(
		() => configuration({ iceCandidatePoolSize: 256 }, false, () => 1),
		Refusal,
	);
	assert.throws(
		() => configuration({ iceCandidatePoolSize: NaN }, false, () => 1),
		Refusal,
	);
	assert.throws(
		() => configuration({ iceCandidatePoolSize: Infinity }, false, () => 1),
		Refusal,
	);
	assert.throws(
		() => configuration({ iceCandidatePoolSize: -1 }, false, () => 1),
		Refusal,
	);
	assert.throws(
		() =>
			configuration(
				{ iceServers: [{ urls: 'stun:stun.example.test?foo=1' }] },
				false,
				() => 1,
			),
		Refusal,
	);
});

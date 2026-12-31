import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-blocker-build-warm-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outBuild = join(outDir, 'build.mjs');
	const outWarm = join(outDir, 'warm.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/blocker/build.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outBuild,
		}),
		esbuild.build({
			entryPoints: ['src/blocker/warm.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outWarm,
		}),
	]);
	const [buildMod, warmMod] = await Promise.all([
		import(pathToFileURL(outBuild).href),
		import(pathToFileURL(outWarm).href),
	]);
	return {
		buildEngine: buildMod.buildEngine,
		warmBlocker: warmMod.warmBlocker,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('blocker buildEngine and warmBlocker behavioral with mock WebAssembly.Instance', async () => {
	const { buildEngine, warmBlocker, cleanup } = await loadModules();
	const prevInstance = WebAssembly.Instance;
	try {
		const calls = [];
		let buildReturn = 0;
		const mem = new WebAssembly.Memory({ initial: 1 });
		const engineBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

		WebAssembly.Instance = function (_module, imports) {
			assert.equal(imports.e.r(), -1);
			let cursor = 0;
			let lastResult = new Uint8Array(0);
			return {
				exports: {
					memory: mem,
					a(len) {
						const ptr = cursor;
						cursor += Math.max(len, 1);
						if (cursor > mem.buffer.byteLength - 64) cursor = 0;
						return ptr;
					},
					r(ptr, len, flags) {
						const data = new Uint8Array(mem.buffer, ptr, len).slice();
						calls.push({ flags, len, text: new TextDecoder().decode(data) });
						if (flags === 2) {
							if (buildReturn !== 0) return buildReturn;
							lastResult = engineBytes;
							new Uint8Array(mem.buffer, 0, lastResult.length).set(lastResult);
							return 0;
						}
						return 0;
					},
					p: () => 0,
					n: () => lastResult.length,
				},
			};
		};

		// buildEngine success
		const out = buildEngine({}, [
			{ text: '||ads.test^', flags: 0 },
			{ text: '0.0.0.0 track.test', flags: 16 },
		]);
		assert.deepEqual(Array.from(out), [0xde, 0xad, 0xbe, 0xef]);
		assert.equal(calls[0].flags, 1);
		assert.equal(calls[0].text, '||ads.test^');
		assert.equal(calls[1].flags, 1 | 16);
		assert.equal(calls[2].flags, 2);

		// buildEngine returns null when module refuses build
		buildReturn = 1;
		assert.equal(buildEngine({}, [{ text: 'bad', flags: 0 }]), null);

		// warmBlocker runs full addList/build/resources/load/check/csp/cosmetic sequence
		buildReturn = 0;
		calls.length = 0;
		warmBlocker({});
		assert.ok(calls.some((c) => c.flags === 1)); // addList
		assert.ok(calls.some((c) => c.flags === 2)); // build
		assert.ok(calls.some((c) => c.flags === 3)); // load
		assert.ok(calls.some((c) => c.flags === 4)); // resources
		assert.ok(calls.some((c) => c.flags === 5)); // check
		assert.ok(calls.some((c) => c.flags === 6)); // csp
		assert.ok(calls.some((c) => c.flags === 7)); // cosmetic

		// warmBlocker swallows traps
		WebAssembly.Instance = function () {
			throw new Error('trap');
		};
		assert.doesNotThrow(() => warmBlocker({}));
	} finally {
		WebAssembly.Instance = prevInstance;
		cleanup();
	}
});

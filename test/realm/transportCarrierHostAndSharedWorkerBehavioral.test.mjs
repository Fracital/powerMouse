import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ch-sw-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { serveCarriers } from './src/transport/carrierHost.ts';
					export {
						sharedWorkerName,
						startSharedWorker,
						withSharedWorker,
					} from './src/transport/sharedWorker.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('sharedWorker helpers handle missing SharedWorker, non-object options, and live SharedWorker', async () => {
	const { mod, dir } = await loadModules();
	const savedSharedWorker = globalThis.SharedWorker;
	try {
		assert.equal(
			mod.sharedWorkerName('https://host.example/tor.js'),
			'stomp-shared https://host.example/tor.js',
		);

		delete globalThis.SharedWorker;
		assert.equal(mod.startSharedWorker('https://host.example/tor.js'), null);

		const plain = { options: [{ a: 1 }] };
		assert.deepEqual(mod.withSharedWorker(plain, 'https://host.example/'), {
			descriptor: plain,
			transfer: [],
		});

		const nonObjectOpt = { sharedWorker: '/tor.js', options: ['bad'] };
		assert.deepEqual(
			mod.withSharedWorker(nonObjectOpt, 'https://host.example/'),
			{ descriptor: nonObjectOpt, transfer: [] },
		);

		const created = [];
		const fakePort = { kind: 'port' };
		globalThis.SharedWorker = class FakeSharedWorker {
			constructor(script, opts) {
				created.push({ script, opts });
				this.port = fakePort;
			}
			addEventListener() {}
		};
		const res = mod.withSharedWorker(
			{ sharedWorker: '/tor.js', options: [{ mode: 'fast' }, 'tail'] },
			'https://host.example/app/',
		);
		assert.equal(created.length, 1);
		assert.equal(created[0].script, 'https://host.example/tor.js');
		assert.equal(
			created[0].opts.name,
			'stomp-shared https://host.example/tor.js',
		);
		assert.equal(created[0].opts.extendedLifetime, true);
		assert.deepEqual(res.transfer, [fakePort]);
		assert.deepEqual(res.descriptor.options, [
			{ mode: 'fast', sharedWorker: fakePort },
			'tail',
		]);
	} finally {
		if (savedSharedWorker === undefined) delete globalThis.SharedWorker;
		else globalThis.SharedWorker = savedSharedWorker;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('carrierHost serveCarriers registers connect handler on SharedWorkerGlobalScope', async () => {
	const { mod, dir } = await loadModules();
	const savedSetInterval = globalThis.setInterval;
	const savedClearInterval = globalThis.clearInterval;
	const timers = [];
	globalThis.setInterval = (fn, ms) => {
		const id = savedSetInterval(fn, ms);
		id.unref?.();
		timers.push(id);
		return id;
	};
	try {
		const handlers = [];
		const scope = {
			addEventListener(type, fn) {
				handlers.push({ type, fn });
			},
		};
		mod.serveCarriers(scope);
		assert.equal(handlers.length, 1);
		assert.equal(handlers[0].type, 'connect');
		assert.equal(typeof handlers[0].fn, 'function');
	} finally {
		for (const id of timers) savedClearInterval(id);
		globalThis.setInterval = savedSetInterval;
		globalThis.clearInterval = savedClearInterval;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

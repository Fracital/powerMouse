import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadSharedWorker() {
	const outDir = join(
		tmpdir(),
		`stomp-shared-worker-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'sharedWorker.mjs');
	await esbuild.build({
		entryPoints: ['src/transport/sharedWorker.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('sharedWorker: sharedWorkerName and startSharedWorker handle missing, throwing, and live SharedWorker', async () => {
	const { mod, cleanup } = await loadSharedWorker();
	const hadSW = 'SharedWorker' in globalThis;
	const origSW = globalThis.SharedWorker;
	try {
		assert.equal(
			mod.sharedWorkerName('https://app.example/sw.js'),
			'stomp-shared https://app.example/sw.js',
		);

		delete globalThis.SharedWorker;
		assert.equal(mod.startSharedWorker('https://app.example/sw.js'), null);

		globalThis.SharedWorker = function ThrowingSharedWorker() {
			throw new Error('blocked');
		};
		assert.equal(mod.startSharedWorker('https://app.example/sw.js'), null);

		const created = [];
		const fakePort = { id: 'port-1' };
		globalThis.SharedWorker = class FakeSharedWorker {
			constructor(script, opts) {
				this.events = [];
				this.port = fakePort;
				created.push({ script, opts, instance: this });
			}
			addEventListener(type, fn) {
				this.events.push({ type, fn });
			}
		};
		const port = mod.startSharedWorker('https://app.example/tor.js');
		assert.equal(port, fakePort);
		assert.equal(created.length, 1);
		assert.equal(created[0].script, 'https://app.example/tor.js');
		assert.deepEqual(created[0].opts, {
			type: 'module',
			name: 'stomp-shared https://app.example/tor.js',
			extendedLifetime: true,
		});
		assert.equal(created[0].instance.events[0].type, 'error');
		// Error listener is a no-op and does not throw.
		assert.doesNotThrow(() => created[0].instance.events[0].fn());
	} finally {
		if (hadSW) globalThis.SharedWorker = origSW;
		else delete globalThis.SharedWorker;
		cleanup();
	}
});

test('sharedWorker: withSharedWorker resolves URL, merges options, and leaves invalid descriptors unchanged', async () => {
	const { mod, cleanup } = await loadSharedWorker();
	const hadSW = 'SharedWorker' in globalThis;
	const origSW = globalThis.SharedWorker;
	try {
		const calls = [];
		globalThis.SharedWorker = class FakeSharedWorker {
			constructor(script, opts) {
				this.port = { id: `port-${calls.length}` };
				calls.push({ script, opts, port: this.port });
			}
			addEventListener() {}
		};

		// No sharedWorker string -> unchanged.
		const plain = { options: [{ wisp: 'wss://w.example' }] };
		assert.deepEqual(mod.withSharedWorker(plain, 'https://host.example/app/'), {
			descriptor: plain,
			transfer: [],
		});

		// Primitive or null first option -> unchanged.
		for (const badFirst of [null, 'str', 42, false]) {
			const desc = { sharedWorker: './tor.js', options: [badFirst] };
			assert.deepEqual(
				mod.withSharedWorker(desc, 'https://host.example/app/'),
				{ descriptor: desc, transfer: [] },
			);
		}
		assert.equal(calls.length, 0);

		// Missing options -> creates [{ sharedWorker: port }].
		const noOpts = mod.withSharedWorker(
			{ sharedWorker: './tor.js' },
			'https://host.example/app/page',
		);
		assert.equal(calls[0].script, 'https://host.example/app/tor.js');
		assert.equal(noOpts.transfer.length, 1);
		assert.equal(noOpts.descriptor.options[0].sharedWorker, calls[0].port);

		// Existing first option object and trailing args are preserved.
		const origOpt = { wisp: 'wss://w.example', retry: true };
		const withOpts = mod.withSharedWorker(
			{ sharedWorker: '/shared/tor.js', options: [origOpt, 'extra'] },
			'https://host.example/app/page',
		);
		assert.equal(calls[1].script, 'https://host.example/shared/tor.js');
		assert.deepEqual(withOpts.descriptor.options, [
			{ wisp: 'wss://w.example', retry: true, sharedWorker: calls[1].port },
			'extra',
		]);
		assert.equal('sharedWorker' in origOpt, false);
		assert.deepEqual(withOpts.transfer, [calls[1].port]);

		// When SharedWorker is absent, descriptor is returned unchanged.
		delete globalThis.SharedWorker;
		const desc = { sharedWorker: './tor.js', options: [{ a: 1 }] };
		assert.deepEqual(mod.withSharedWorker(desc, 'https://host.example/'), {
			descriptor: desc,
			transfer: [],
		});
	} finally {
		if (hadSW) globalThis.SharedWorker = origSW;
		else delete globalThis.SharedWorker;
		cleanup();
	}
});

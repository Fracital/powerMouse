import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleSealedCopies() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/sealedCopies.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-trusted',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/trusted$/ }, () => ({
						path: 'stub-trusted',
						namespace: 'stub-trusted',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-trusted' }, () => ({
						contents: `export function trustedScriptURL(s) { return s; }`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeNatives({ onPost, failBlobWorker = false } = {}) {
	const workers = [];
	let objectUrlCount = 0;
	let clock = 100;

	class FakeWorker {
		constructor(url) {
			this.url = url;
			this.terminated = false;
			this.listeners = { message: [], error: [] };
			workers.push(this);
		}
		addEventListener(type, fn) {
			this.listeners[type].push(fn);
		}
		emit(type, event) {
			for (const fn of this.listeners[type]) fn(event);
		}
		postMessage(msg) {
			if (failBlobWorker && this.url.startsWith('blob:')) {
				queueMicrotask(() => this.emit('error', {}));
				return;
			}
			onPost(this, msg);
		}
		terminate() {
			this.terminated = true;
		}
	}

	const natives = {
		Worker: FakeWorker,
		Blob,
		URL: {
			createObjectURL() {
				return `blob:sealer-${++objectUrlCount}`;
			},
		},
		createObjectURL() {
			return `blob:sealer-${++objectUrlCount}`;
		},
		listen(type, fn) {
			this.addEventListener(type, fn);
		},
		post(msg) {
			this.postMessage(msg);
		},
		terminate() {
			this.terminate();
		},
		dataOf() {
			return this.data;
		},
		now: () => clock,
		setTimeout: (fn, ms = 0) => {
			if (ms >= 3000) return 0;
			const t = setTimeout(fn, 0);
			t.unref?.();
			return t;
		},
	};

	return {
		natives,
		workers,
		getObjectUrlCount: () => objectUrlCount,
		advanceClock: (ms) => {
			clock += ms;
		},
	};
}

test('sealedURL returns null when natives are unavailable', async () => {
	const { sealedURL } = await bundleSealedCopies();
	const out = await sealedURL(null, new Blob(['img']), async () => true);
	assert.equal(out, null);
});

test('sealedURL mints in worker, primes before terminate, probes dead sentinel, and handles prime failure', async () => {
	const { sealedURL } = await bundleSealedCopies();
	let primedUrl = null;
	let seq = 0;

	const env = makeNatives({
		onPost(worker, [id, payload]) {
			queueMicrotask(() => {
				if (typeof payload === 'string') {
					worker.emit('message', { data: [id, '0'] });
				} else {
					worker.emit('message', { data: [id, `blob:minted-${++seq}`] });
				}
			});
		},
	});

	const out = await sealedURL(env.natives, new Blob(['png']), async (url) => {
		primedUrl = url;
		assert.equal(env.workers[0].terminated, false);
		return true;
	});
	assert.equal(out, primedUrl);
	assert.match(out, /^blob:minted-/);
	assert.equal(env.workers[0].terminated, true);

	// prime returning false returns null and still terminates worker
	env.advanceClock(200);
	const denied = await sealedURL(
		env.natives,
		new Blob(['png']),
		async () => false,
	);
	assert.equal(denied, null);
});

test('sealedURL falls back to routed worker when blob worker errors before answering', async () => {
	const { sealedURL } = await bundleSealedCopies();
	const env = makeNatives({
		failBlobWorker: true,
		onPost(worker, [id, payload]) {
			queueMicrotask(() => {
				worker.emit('message', {
					data: [id, typeof payload === 'string' ? '0' : 'blob:routed-ok'],
				});
			});
		},
	});

	const out = await sealedURL(
		env.natives,
		new Blob(['img']),
		async () => true,
		'/stomp/k1/sealer.js',
	);
	assert.equal(out, 'blob:routed-ok');
	assert.ok(env.workers.some((w) => w.url === '/stomp/k1/sealer.js'));
});

test('sealedURL uses routed worker immediately when refuses.worker is true', async () => {
	const { sealedURL } = await bundleSealedCopies();
	const env = makeNatives({
		onPost(worker, [id, payload]) {
			queueMicrotask(() => {
				worker.emit('message', {
					data: [id, typeof payload === 'string' ? '0' : 'blob:direct-routed'],
				});
			});
		},
	});

	const out = await sealedURL(
		env.natives,
		new Blob(['img']),
		async () => true,
		'/stomp/k1/sealer.js',
		{ worker: true, fetch: true },
	);
	assert.equal(out, 'blob:direct-routed');
	assert.equal(env.getObjectUrlCount(), 0);
	assert.equal(env.workers[0].url, '/stomp/k1/sealer.js');
});

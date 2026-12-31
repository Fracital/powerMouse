import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function withFakeBrowser(
	{
		isolated = false,
		workerResult = true,
		workerError = false,
		pTitle = null,
		pIsolated = false,
		dApart = true,
		dIsolated = true,
		blankAccessible = true,
		blankTitleThrows = false,
	},
	fn,
) {
	const origDocument = globalThis.document;
	const origWorker = globalThis.Worker;
	const origAddEventListener = globalThis.addEventListener;
	const origRemoveEventListener = globalThis.removeEventListener;
	const origIsolatedDesc = Reflect.getOwnPropertyDescriptor(
		globalThis,
		'crossOriginIsolated',
	);

	const globalListeners = new Map();
	const emit = (type, event) => {
		for (const cb of [...(globalListeners.get(type) ?? [])]) cb(event);
	};

	globalThis.addEventListener = (type, cb) => {
		globalListeners.set(type, [...(globalListeners.get(type) ?? []), cb]);
	};
	globalThis.removeEventListener = (type, cb) => {
		globalListeners.set(
			type,
			(globalListeners.get(type) ?? []).filter((f) => f !== cb),
		);
	};
	Reflect.defineProperty(globalThis, 'crossOriginIsolated', {
		configurable: true,
		value: isolated,
	});

	const createdWorkers = [];
	globalThis.Worker = class FakeWorker {
		constructor(url) {
			this.url = url;
			this.terminated = false;
			createdWorkers.push(this);
			queueMicrotask(() => {
				if (workerError) this.onerror?.();
				else this.onmessage?.({ data: workerResult });
			});
		}
		terminate() {
			this.terminated = true;
		}
	};

	let isolationKey = null;
	globalThis.document = {
		createElement(tag) {
			assert.equal(tag, 'iframe');
			const listeners = new Map();
			const frame = {
				allow: '',
				hidden: false,
				style: {},
				src: '',
				removed: false,
				contentWindow: { crossOriginIsolated: pIsolated, frames: [] },
				contentDocument: null,
				addEventListener(type, cb) {
					listeners.set(type, [...(listeners.get(type) ?? []), cb]);
				},
				removeEventListener(type, cb) {
					listeners.set(
						type,
						(listeners.get(type) ?? []).filter((f) => f !== cb),
					);
				},
				remove() {
					this.removed = true;
				},
			};
			frame._emit = (type) => {
				for (const cb of [...(listeners.get(type) ?? [])]) cb();
			};
			return frame;
		},
		body: {
			append(frame) {
				if (frame.src.startsWith('data:text/html,')) {
					const child = {
						location: {
							set href(v) {
								this._href = v;
								queueMicrotask(() => {
									emit('message', {
										source: frame.contentWindow,
										data: { [isolationKey]: 2 },
									});
								});
							},
						},
					};
					if (blankTitleThrows) {
						Object.defineProperty(child, 'location', {
							get() {
								throw new Error('cross-origin');
							},
						});
					} else if (blankAccessible) {
						child.document = {};
					} else {
						Object.defineProperty(child, 'document', {
							get() {
								throw new Error('cross-origin');
							},
						});
					}
					frame.contentWindow.frames = [child];
					queueMicrotask(() => {
						emit('message', {
							source: frame.contentWindow,
							data: { [isolationKey]: 1 },
						});
					});
					return;
				}
				if (frame.src.endsWith('/p')) {
					frame.contentDocument = { title: pTitle ?? isolationKey };
					queueMicrotask(() => frame._emit('load'));
					return;
				}
				if (frame.src.endsWith('/d')) {
					if (dApart) {
						Object.defineProperty(frame, 'contentDocument', {
							get() {
								throw new Error('SecurityError');
							},
						});
						queueMicrotask(() => {
							frame._emit('load');
							emit('message', {
								source: frame.contentWindow,
								data: `${isolationKey}${dIsolated ? 'true' : 'false'}`,
							});
						});
					} else {
						frame.contentDocument = { title: isolationKey };
						queueMicrotask(() => frame._emit('load'));
					}
				}
			},
		},
	};

	return Promise.resolve()
		.then(() =>
			fn({
				createdWorkers,
				setKey: (k) => {
					isolationKey = k;
				},
			}),
		)
		.finally(() => {
			globalThis.document = origDocument;
			globalThis.Worker = origWorker;
			globalThis.addEventListener = origAddEventListener;
			globalThis.removeEventListener = origRemoveEventListener;
			if (origIsolatedDesc) {
				Reflect.defineProperty(
					globalThis,
					'crossOriginIsolated',
					origIsolatedDesc,
				);
			} else {
				delete globalThis.crossOriginIsolated;
			}
		});
}

test('probeIsolation skips worker/permission probes when document is not isolated', async () => {
	const iso = await bundleAndImport('src/isolation.ts');
	const mod = await bundleAndImport('src/controller/isolationProbe.ts');

	await withFakeBrowser(
		{ isolated: false, dApart: true, dIsolated: true, blankAccessible: true },
		async ({ createdWorkers, setKey }) => {
			setKey(iso.ISOLATION_PROBE);
			const result = await mod.probeIsolation('/stomp/k1/');
			assert.equal(createdWorkers.length, 0);
			assert.deepEqual(result, {
				credentialless: true,
				permission: true,
				dip: true,
				blank: true,
			});
		},
	);
});

test('probeIsolation runs all probes when isolated and returns null on failure', async () => {
	const iso = await bundleAndImport('src/isolation.ts');
	const mod = await bundleAndImport('src/controller/isolationProbe.ts');

	// All probes succeed with isolated=true and permission frame isolated (Firefox-like).
	await withFakeBrowser(
		{
			isolated: true,
			workerResult: false,
			pIsolated: true,
			dApart: false,
			blankAccessible: false,
		},
		async ({ createdWorkers, setKey }) => {
			setKey(iso.ISOLATION_PROBE);
			const result = await mod.probeIsolation('/stomp/k1/');
			assert.equal(createdWorkers.length, 1);
			assert.equal(createdWorkers[0].terminated, true);
			assert.deepEqual(result, {
				credentialless: false,
				permission: false,
				dip: false,
				blank: false,
			});
		},
	);

	// Worker error makes probeIsolation return null.
	await withFakeBrowser(
		{ isolated: true, workerError: true },
		async ({ setKey }) => {
			setKey(iso.ISOLATION_PROBE);
			assert.equal(await mod.probeIsolation('/stomp/k1/'), null);
		},
	);

	// Refused permission frame (wrong title) returns null.
	await withFakeBrowser(
		{ isolated: true, pTitle: 'Error Page' },
		async ({ setKey }) => {
			setKey(iso.ISOLATION_PROBE);
			assert.equal(await mod.probeIsolation('/stomp/k1/'), null);
		},
	);
});

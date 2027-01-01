import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('controller messages exports stable protocol constants', async () => {
	const msgs = await loadModule('src/controller/messages.ts');
	assert.equal(msgs.REMOTE_RPC, 'stomp-remote');
	assert.equal(msgs.STORAGE_BLOCKED, 'StorageBlockedError');
	assert.equal(msgs.EMBEDDER_REFUSED, 'EmbedderRefusedError');
	assert.equal(msgs.CONTROLLER_FRAME_ERROR, 'ControllerFrameError');
	assert.equal(msgs.FRAME_HELLO, '$stomp$frameHello');
	assert.equal(msgs.FRAME_REFUSED, '$stomp$frameRefused');
});

test('mediaVerdict enforces allow deny policy, skips without featurePolicy, stops tracks, and serializes probes', async () => {
	const { mediaVerdict } = await loadModule('src/controller/mediaVerdict.ts');
	const origDocument = globalThis.document;
	try {
		const created = [];
		let active = 0;
		let maxActive = 0;
		let stopCount = 0;
		let nextBehavior = 'no-feature-policy';

		globalThis.document = {
			createElement(tag) {
				assert.equal(tag, 'iframe');
				const attrs = {};
				const el = {
					hidden: false,
					setAttribute(k, v) {
						attrs[k] = v;
					},
					attrs,
					contentDocument: null,
					contentWindow: null,
					remove() {
						el.removed = true;
					},
					removed: false,
				};
				created.push(el);
				return el;
			},
			documentElement: {
				appendChild(el) {
					if (nextBehavior === 'no-feature-policy') {
						el.contentDocument = {};
						el.contentWindow = {};
					} else if (nextBehavior === 'not-allowed') {
						el.contentDocument = { featurePolicy: {} };
						el.contentWindow = {
							navigator: {
								mediaDevices: {
									async getUserMedia() {
										active++;
										maxActive = Math.max(maxActive, active);
										await new Promise((r) => setTimeout(r, 5));
										active--;
										const err = new Error('Permission denied');
										err.name = 'NotAllowedError';
										throw err;
									},
								},
							},
						};
					} else if (nextBehavior === 'type-error') {
						el.contentDocument = { featurePolicy: {} };
						el.contentWindow = {
							navigator: {
								mediaDevices: {
									async getUserMedia() {
										const err = new TypeError('Invalid constraints');
										throw err;
									},
								},
							},
						};
					} else if (nextBehavior === 'unexpected-stream') {
						el.contentDocument = { featurePolicy: {} };
						el.contentWindow = {
							navigator: {
								mediaDevices: {
									async getUserMedia() {
										return {
											getTracks() {
												return [
													{
														stop() {
															stopCount++;
														},
													},
												];
											},
										};
									},
								},
							},
						};
					}
				},
			},
		};

		// Without document.featurePolicy (Firefox), returns null without probing.
		nextBehavior = 'no-feature-policy';
		assert.equal(await mediaVerdict({ video: true }), null);
		assert.equal(created[0].attrs.allow, "camera 'none'; microphone 'none'");
		assert.equal(created[0].removed, true);

		// Concurrent NotAllowedError probes are serialized (maxActive === 1).
		nextBehavior = 'not-allowed';
		const [v1, v2] = await Promise.all([
			mediaVerdict({ video: true }),
			mediaVerdict({ audio: true }),
		]);
		assert.equal(maxActive, 1);
		assert.deepEqual(v1, {
			name: 'NotAllowedError',
			message: 'Permission denied',
		});
		assert.deepEqual(v2, {
			name: 'NotAllowedError',
			message: 'Permission denied',
		});

		// TypeError constraint error surfaces verbatim.
		nextBehavior = 'type-error';
		assert.deepEqual(await mediaVerdict({}), {
			name: 'TypeError',
			message: 'Invalid constraints',
		});

		// Unexpected MediaStream resolution stops all tracks and returns null.
		nextBehavior = 'unexpected-stream';
		assert.equal(await mediaVerdict({ video: true }), null);
		assert.equal(stopCount, 1);
	} finally {
		globalThis.document = origDocument;
	}
});

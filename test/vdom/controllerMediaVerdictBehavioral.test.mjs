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

function withFakeDoc(setup, fn) {
	const origDocument = globalThis.document;
	let active = 0;
	let maxActive = 0;
	const frames = [];

	const fakeDocument = {
		createElement(tag) {
			assert.equal(tag, 'iframe');
			const attrs = {};
			const frame = {
				hidden: false,
				attrs,
				removed: false,
				setAttribute(k, v) {
					attrs[k] = v;
				},
				remove() {
					if (!this.removed) {
						this.removed = true;
						active -= 1;
					}
				},
				contentDocument:
					setup.featurePolicy === false ? {} : { featurePolicy: {} },
				contentWindow: {
					navigator: {
						mediaDevices:
							setup.mediaDevices === false
								? undefined
								: {
										getUserMedia: (constraints) =>
											setup.getUserMedia(constraints, frame),
									},
					},
				},
			};
			frames.push(frame);
			return frame;
		},
		documentElement: {
			appendChild(frame) {
				if (setup.throwAppend) throw new Error('sandboxed');
				active += 1;
				if (active > maxActive) maxActive = active;
				frame.appended = true;
			},
		},
	};

	globalThis.document = fakeDocument;
	return Promise.resolve()
		.then(() =>
			fn({ frames, getMaxActive: () => maxActive, getActive: () => active }),
		)
		.finally(() => {
			globalThis.document = origDocument;
		});
}

test('mediaVerdict returns name/message/constraint and stops unexpected streams', async () => {
	const mod = await bundleAndImport('src/controller/mediaVerdict.ts');

	// Returns { name, message } on rejection without constraint.
	await withFakeDoc(
		{
			getUserMedia: async () => {
				const err = new Error('Permission denied');
				err.name = 'NotAllowedError';
				throw err;
			},
		},
		async ({ frames, getActive }) => {
			const v = await mod.mediaVerdict({ video: true });
			assert.deepEqual(v, {
				name: 'NotAllowedError',
				message: 'Permission denied',
			});
			assert.equal(frames[0].attrs.allow, "camera 'none'; microphone 'none'");
			assert.equal(frames[0].hidden, true);
			assert.equal(getActive(), 0);
		},
	);

	// Includes constraint when error has string constraint property.
	await withFakeDoc(
		{
			getUserMedia: async () => {
				const err = new Error('Unsatisfiable');
				err.name = 'OverconstrainedError';
				err.constraint = 'width';
				throw err;
			},
		},
		async () => {
			const v = await mod.mediaVerdict({ video: { width: 99999 } });
			assert.deepEqual(v, {
				name: 'OverconstrainedError',
				message: 'Unsatisfiable',
				constraint: 'width',
			});
		},
	);

	// Unexpected stream stops all tracks and returns null.
	let stopped = 0;
	await withFakeDoc(
		{
			getUserMedia: async () => ({
				getTracks: () => [
					{ stop: () => (stopped += 1) },
					{ stop: () => (stopped += 1) },
				],
			}),
		},
		async () => {
			assert.equal(await mod.mediaVerdict({ audio: true }), null);
			assert.equal(stopped, 2);
		},
	);

	// Non-object rejection returns null.
	await withFakeDoc(
		{
			getUserMedia: async () => {
				throw 'raw string';
			},
		},
		async () => {
			assert.equal(await mod.mediaVerdict({}), null);
		},
	);
});

test('mediaVerdict guards missing featurePolicy/mediaDevices/appendChild and serializes calls', async () => {
	const mod = await bundleAndImport('src/controller/mediaVerdict.ts');

	// Missing featurePolicy (Firefox) returns null without calling getUserMedia.
	let called = false;
	await withFakeDoc(
		{
			featurePolicy: false,
			getUserMedia: async () => {
				called = true;
			},
		},
		async () => {
			assert.equal(await mod.mediaVerdict({ video: true }), null);
			assert.equal(called, false);
		},
	);

	// Missing mediaDevices returns null.
	await withFakeDoc({ mediaDevices: false }, async () => {
		assert.equal(await mod.mediaVerdict({ video: true }), null);
	});

	// Throwing appendChild returns null.
	await withFakeDoc({ throwAppend: true }, async () => {
		assert.equal(await mod.mediaVerdict({ video: true }), null);
	});

	// Concurrent calls run one iframe at a time.
	await withFakeDoc(
		{
			getUserMedia: (c) =>
				new Promise((_, reject) => {
					setTimeout(() => {
						const err = new Error(String(c.id));
						err.name = 'NotFoundError';
						reject(err);
					}, 10);
				}),
		},
		async ({ getMaxActive, getActive }) => {
			const [a, b, c] = await Promise.all([
				mod.mediaVerdict({ id: 1 }),
				mod.mediaVerdict({ id: 2 }),
				mod.mediaVerdict({ id: 3 }),
			]);
			assert.equal(a.message, '1');
			assert.equal(b.message, '2');
			assert.equal(c.message, '3');
			assert.equal(getMaxActive(), 1);
			assert.equal(getActive(), 0);
		},
	);
});

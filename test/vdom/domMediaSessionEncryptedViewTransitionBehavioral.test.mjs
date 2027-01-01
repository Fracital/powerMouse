import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadMediaSession() {
	const outDir = join(
		tmpdir(),
		`stomp-media-sess-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'mediaSession.mjs');
	await esbuild.build({
		entryPoints: ['src/inject/dom/modules/MediaSession.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		external: ['stomp:*'],
		plugins: [
			{
				name: 'stub-deferred',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/deferred$/ }, (args) => ({
						path: args.path,
						namespace: 'stub-def',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-def' }, () => ({
						contents: `
export const partAtHand = () => undefined;
export const deferred = (name) => {
  if (name === 'routedArtwork') return (_client, list) =>
    Array.isArray(list) ? list.map((x) => ({ ...x, src: 'routed:' + x.src })) : list;
  if (name === 'artworkView') return (_client, list) =>
    Object.freeze(list.map((x) => ({ ...x, src: String(x.src).replace(/^routed:/, '') })));
  return () => {};
};
`,
					}));
				},
			},
		],
		outfile: outFile,
	});
	return {
		mediaSession: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('MediaSessionModule routes artwork in constructor/setter and caches unrouted getter views (W858)', async () => {
	const { mediaSession, cleanup } = await loadMediaSession();
	try {
		const MediaSessionModule = mediaSession.default;
		const backing = new WeakMap();
		class FakeMediaMetadata {
			constructor(init = {}) {
				backing.set(this, init.artwork ?? []);
			}
			get artwork() {
				return backing.get(this);
			}
			set artwork(value) {
				backing.set(this, value);
			}
		}
		const global = { MediaMetadata: FakeMediaMetadata };
		const proxyModule = {
			wrapFunction: (orig, fn, isCtor) => {
				if (!isCtor) {
					return function (...args) {
						return fn(orig, this, args);
					};
				}
				const wrapped = function (...args) {
					return fn(orig, this, args, new.target);
				};
				wrapped.prototype = orig.prototype;
				return wrapped;
			},
		};
		const client = {
			global,
			getModule: () => proxyModule,
		};
		const mod = new MediaSessionModule(client);
		mod.apply();

		const meta = new global.MediaMetadata({
			title: 'Track',
			artwork: [{ src: 'https://example.com/cover.png' }],
		});
		assert.deepEqual(backing.get(meta), [
			{ src: 'routed:https://example.com/cover.png' },
		]);
		const view1 = meta.artwork;
		const view2 = meta.artwork;
		assert.equal(view1, view2);
		assert.equal(Object.isFrozen(view1), true);
		assert.deepEqual(view1, [{ src: 'https://example.com/cover.png' }]);

		meta.artwork = [{ src: 'https://example.com/next.png' }];
		assert.deepEqual(backing.get(meta), [
			{ src: 'routed:https://example.com/next.png' },
		]);
		assert.deepEqual(meta.artwork, [{ src: 'https://example.com/next.png' }]);
	} finally {
		cleanup();
	}
});

test('MediaEncryptedModule and ViewTransitionModule bundle cleanly with virtual stomp:* external (W858)', async () => {
	for (const entry of [
		'src/inject/dom/modules/MediaEncrypted.ts',
		'src/inject/dom/modules/ViewTransition.ts',
	]) {
		const res = await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			write: false,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			external: ['stomp:*'],
		});
		assert.equal(res.errors.length, 0);
		assert.ok(res.outputFiles[0].text.length > 0);
	}
});

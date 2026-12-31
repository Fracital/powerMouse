import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function runEntry(entry, stubs = {}) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (Object.hasOwn(stubs, args.path)) {
							return { path: args.path, namespace: 'stub' };
						}
						return null;
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs[args.path],
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	await import(`data:text/javascript;base64,${encoded}`);
}

test('activationPart.ts and passkeysPart.ts publish deferred exports onto __stompParts.made', async (t) => {
	const prev = globalThis.__stompParts;
	t.after(() => {
		if (prev === undefined) delete globalThis.__stompParts;
		else globalThis.__stompParts = prev;
	});

	const partsA = {};
	globalThis.__stompParts = partsA;
	await runEntry('src/inject/dom/activationPart.ts', {
		'./activationGates': `
			export function activationGates() { return 'ag'; }
			export function gated() { return 'g'; }
			export function walkInput() { return 'wi'; }
		`,
	});
	assert.equal(partsA.made.activationGates(), 'ag');
	assert.equal(partsA.made.gated(), 'g');
	assert.equal(partsA.made.walkInput(), 'wi');

	const partsP = {};
	globalThis.__stompParts = partsP;
	await runEntry('src/inject/dom/passkeysPart.ts', {
		'./passkeys': `export function passkeys() { return 'pk'; }`,
	});
	assert.equal(partsP.made.passkeys(), 'pk');
});

test('rtcStackEntry.ts publishes build and install delegating to WebRTCStack', async (t) => {
	const prev = globalThis.__stompRtcOut;
	t.after(() => {
		if (prev === undefined) delete globalThis.__stompRtcOut;
		else globalThis.__stompRtcOut = prev;
	});

	const out = {};
	globalThis.__stompRtcOut = out;
	await runEntry('src/inject/dom/rtcStackEntry.ts', {
		'../../version': `export const BUILD = '9.9.9-test';`,
		'./rtcStack': `
			export default class WebRTCStack {
				install(ctx) { return { installedWith: ctx }; }
			}
		`,
	});
	assert.equal(out.api.build, '9.9.9-test');
	const ctx = { id: 'ctx-1' };
	assert.deepEqual(out.api.install(ctx), { installedWith: ctx });
});

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('taintRefusals formats WebGL, VideoFrame, and both OffscreenCanvas wording variants', async () => {
	const { textureRefusal, videoFrameRefusal, exportRefusal } = await load(
		'src/inject/dom/taintRefusals.ts',
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGLRenderingContext', 'image'),
		"Failed to execute 'texImage2D' on 'WebGLRenderingContext': The image element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGL2RenderingContext', 'video'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The video element contains cross-origin data, and may not be loaded.",
	);
	assert.ok(videoFrameRefusal().includes("VideoFrames can't be created"));

	const fakeGlobal = {
		OffscreenCanvas: class {
			constructor() {}
		},
	};
	assert.ok(
		(
			await exportRefusal(fakeGlobal, async () => {
				throw new Error('Failed on "OffscreenCanvas"');
			})
		).includes('Tainted "OffscreenCanvas" may not be exported.'),
	);
	assert.ok(
		(
			await exportRefusal(fakeGlobal, async () => {
				throw new Error('No context');
			})
		).includes('A tainted OffscreenCanvas may not be exported.'),
	);
});

test('navigationRefusal formats SecurityErrors and precommitRedirect routes or rejects', async () => {
	const { navigationRefusal, precommitRedirect } = await load(
		'src/inject/dom/navigationRefusal.ts',
	);
	const client = {
		opaqueRequests: false,
		baseHref: 'https://a.test/dir/',
		url: { url: new URL('https://a.test/dir/page') },
		global: { DOMException },
	};
	const err = navigationRefusal(client, false, 'https://b.test/');
	assert.equal(err.name, 'SecurityError');
	assert.ok(err.message.includes("origin 'https://a.test'"));

	const opaqueErr = navigationRefusal(
		{ ...client, opaqueRequests: true },
		true,
		'https://b.test/',
	);
	assert.ok(opaqueErr.message.includes("origin 'null'"));

	const calls = [];
	precommitRedirect(
		client,
		[
			function (u) {
				calls.push(u);
				return 'ok';
			},
			{},
			['/next'],
		],
		(u) => u.origin === 'https://a.test',
		(u) => `ROUTED:${u.href}`,
	);
	assert.deepEqual(calls, ['ROUTED:https://a.test/next']);

	assert.throws(
		() =>
			precommitRedirect(
				client,
				[
					() => {
						const e = new Error('bad url');
						e.name = 'SyntaxError';
						throw e;
					},
					{},
					['https://b.test/'],
				],
				(u) => u.origin === 'https://a.test',
				(u) => u.href,
			),
		(e) => e.name === 'SecurityError',
	);
});

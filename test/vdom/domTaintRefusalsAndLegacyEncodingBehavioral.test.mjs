import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { textureRefusal, videoFrameRefusal, exportRefusal } from './src/inject/dom/taintRefusals.ts';
				export { legacyQuery, formEncoding } from './src/inject/dom/legacyEncoding.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('taintRefusals emits exact Chrome wording for texture, VideoFrame, and OffscreenCanvas refusals', async () => {
	const { textureRefusal, videoFrameRefusal, exportRefusal } =
		await loadModules();

	assert.equal(
		textureRefusal('texImage2D', 'WebGLRenderingContext', 'image'),
		"Failed to execute 'texImage2D' on 'WebGLRenderingContext': The image element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGL2RenderingContext', 'video'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The video element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGL2RenderingContext', 'canvas'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The canvas element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGL2RenderingContext', 'other'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The source image contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		videoFrameRefusal(),
		"Failed to construct 'VideoFrame': VideoFrames can't be created from tainted sources.",
	);

	class FakeOffscreenCanvas {}
	const oldMsg = await exportRefusal(
		{ OffscreenCanvas: FakeOffscreenCanvas },
		async () => {
			throw new Error('No rendering context for "OffscreenCanvas".');
		},
	);
	assert.equal(
		oldMsg,
		"Failed to execute 'convertToBlob' on 'OffscreenCanvas': Tainted \"OffscreenCanvas\" may not be exported.",
	);
	const newMsg = await exportRefusal(
		{ OffscreenCanvas: FakeOffscreenCanvas },
		async () => {
			throw new Error('No rendering context for OffscreenCanvas.');
		},
	);
	assert.equal(
		newMsg,
		"Failed to execute 'convertToBlob' on 'OffscreenCanvas': A tainted OffscreenCanvas may not be exported.",
	);
});

test('legacyEncoding handles legacyQuery and formEncoding classification', async () => {
	const { legacyQuery, formEncoding } = await loadModules();

	const sjisEncoder = {
		encoding: 'Shift_JIS',
		encode: (text, hasFrag) => `ENC(${text}:${hasFrag})`,
	};
	const isoEncoder = {
		encoding: 'ISO-2022-JP',
		encode: (text, hasFrag) => `ISO(${text}:${hasFrag})`,
	};

	// ASCII query or fragment before '?' returns null.
	assert.equal(legacyQuery('https://a.test/?q=ascii', sjisEncoder), null);
	assert.equal(legacyQuery('https://a.test/#?q=é', sjisEncoder), null);
	// Non-ASCII query encodes with fragment flag.
	assert.equal(
		legacyQuery('https://a.test/?q=é#frag', sjisEncoder),
		'https://a.test/?ENC(q=é:true)#frag',
	);
	// ISO-2022-JP treats ESC as legacy text.
	assert.equal(
		legacyQuery('https://a.test/?q=\u001bB', isoEncoder),
		'https://a.test/?ISO(q=\u001bB:false)',
	);

	assert.equal(formEncoding('utf-8', sjisEncoder), 'utf-8');
	assert.equal(
		formEncoding('invalid, windows-1252', {
			encoding: 'windows-1252',
			encode: () => '',
		}),
		'document',
	);
	assert.equal(formEncoding('windows-1252', sjisEncoder), 'other');
	assert.equal(formEncoding(null, sjisEncoder), 'document');
	assert.equal(formEncoding(null, null), 'utf-8');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/resumableBody.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('resumableBody parses valid and malformed Content-Range headers on 206 responses', async () => {
	const { resumableBody } = await loadModule();
	const make206 = (contentRange) => {
		const body = new ReadableStream({
			start(c) {
				c.close();
			},
		});
		return {
			status: 206,
			statusText: 'Partial Content',
			httpVersion: '1.1',
			headers: [
				['etag', '"abc"'],
				['content-range', contentRange],
			],
			body,
		};
	};
	const transport = {
		async request() {
			throw new Error('should not be called');
		},
	};
	const url = new URL('https://example.com/video.mp4');

	// Valid Content-Range (> BUFFER_MAX + RESUME_MIN) wraps body in a resumable stream.
	const ok = make206('  BYTES  0-31457279/314572800  ');
	assert.notStrictEqual(resumableBody(transport, url, 'GET', [], ok), ok.body);

	// Invalid Content-Range values return the original body untouched.
	for (const bad of [
		'bytes */314572800',
		'items 0-10/20',
		'bytes 10-5/20',
		'bytes 0-20/20',
		'bytes 0-10/20 extra',
	]) {
		const resp = make206(bad);
		assert.strictEqual(
			resumableBody(transport, url, 'GET', [], resp),
			resp.body,
			`expected unwrapped body for ${bad}`,
		);
	}
});

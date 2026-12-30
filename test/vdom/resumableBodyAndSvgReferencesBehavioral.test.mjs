import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(dataUrl);
}

function makeChunkedStream(chunks) {
	let i = 0;
	let cancelledReason;
	const stream = new ReadableStream({
		pull(controller) {
			if (i < chunks.length) {
				controller.enqueue(chunks[i++]);
			} else {
				controller.close();
			}
		},
		cancel(reason) {
			cancelledReason = reason;
		},
	});
	return {
		stream,
		getCancelledReason: () => cancelledReason,
	};
}

async function readAll(stream) {
	const reader = stream.getReader();
	const parts = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		parts.push(value);
		total += value.byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

test('svgReferences: exports unique SVG href interface names', async () => {
	const { SVG_HREF_INTERFACES } = await bundleAndImport(
		'src/inject/dom/svgReferences.ts',
	);
	assert.ok(Array.isArray(SVG_HREF_INTERFACES));
	assert.equal(new Set(SVG_HREF_INTERFACES).size, SVG_HREF_INTERFACES.length);
	for (const name of [
		'SVGAElement',
		'SVGFEImageElement',
		'SVGFilterElement',
		'SVGGradientElement',
		'SVGImageElement',
		'SVGMPathElement',
		'SVGPatternElement',
		'SVGScriptElement',
		'SVGTextPathElement',
		'SVGUseElement',
	]) {
		assert.ok(
			SVG_HREF_INTERFACES.includes(name),
			`missing expected SVG interface: ${name}`,
		);
	}
});

test('resumableBody: bypasses ineligible responses and h2/h3 transports', async () => {
	const { resumableBody, RESUME_MIN } = await bundleAndImport(
		'src/transport/resumableBody.ts',
	);
	const remote = new URL('https://example.test/video.mp4');
	const bigSize = RESUME_MIN + 1024;
	const transport = {
		async request() {
			throw new Error('should not resume');
		},
	};
	const baseHeaders = [
		['Accept-Ranges', 'bytes'],
		['Content-Length', String(bigSize)],
		['ETag', '"abc"'],
	];

	const makeResponse = (overrides = {}) => ({
		status: 200,
		statusText: 'OK',
		headers: baseHeaders,
		body: makeChunkedStream([new Uint8Array(16)]).stream,
		...overrides,
	});

	for (const [label, method, response] of [
		['POST method', 'POST', makeResponse()],
		['404 status', 'GET', makeResponse({ status: 404 })],
		['h2 httpVersion', 'GET', makeResponse({ httpVersion: 'h2' })],
		['h3 httpVersion', 'GET', makeResponse({ httpVersion: 'h3' })],
		[
			'too small',
			'GET',
			makeResponse({
				headers: [
					['Accept-Ranges', 'bytes'],
					['Content-Length', String(RESUME_MIN)],
					['ETag', '"abc"'],
				],
			}),
		],
		[
			'weak etag only',
			'GET',
			makeResponse({
				headers: [
					['Accept-Ranges', 'bytes'],
					['Content-Length', String(bigSize)],
					['ETag', 'W/"abc"'],
				],
			}),
		],
		[
			'missing accept-ranges',
			'GET',
			makeResponse({
				headers: [
					['Content-Length', String(bigSize)],
					['ETag', '"abc"'],
				],
			}),
		],
		[
			'gzip encoding',
			'GET',
			makeResponse({
				headers: [...baseHeaders, ['Content-Encoding', 'gzip']],
			}),
		],
	]) {
		const out = resumableBody(transport, remote, method, [], response);
		assert.equal(out, response.body, `expected bypass for ${label}`);
	}
});

test('resumableBody: cancels when buffer fills and resumes with Range/If-Range', async () => {
	const { resumableBody, BUFFER_MAX, RESUME_MIN } = await bundleAndImport(
		'src/transport/resumableBody.ts',
	);
	const remote = new URL('https://example.test/large.bin');
	const chunkSize = 4 * 1024 * 1024;
	const firstChunkCount = BUFFER_MAX / chunkSize;
	const remainingSize = RESUME_MIN + chunkSize;
	const totalSize = BUFFER_MAX + remainingSize;

	const firstChunks = [];
	for (let i = 0; i < firstChunkCount + 1; i++) {
		const buf = new Uint8Array(chunkSize);
		buf.fill(i + 1);
		firstChunks.push(buf);
	}
	const first = makeChunkedStream(firstChunks);

	const resumeCalls = [];
	const transport = {
		async request(url, method, body, headers) {
			resumeCalls.push({ url: url.href, method, body, headers });
			const rangeHeader = headers.find((h) => h[0] === 'Range');
			const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader[1]);
			const from = Number(match[1]);
			const to = Number(match[2]);
			const tailChunks = [];
			for (let pos = from; pos <= to; pos += chunkSize) {
				const len = Math.min(chunkSize, to - pos + 1);
				const buf = new Uint8Array(len);
				buf.fill(Math.floor(pos / chunkSize) + 1);
				tailChunks.push(buf);
			}
			return {
				status: 206,
				statusText: 'Partial Content',
				headers: [
					['Content-Range', `bytes ${from}-${to}/${totalSize}`],
					['ETag', '"strong-1"'],
					['Content-Encoding', 'identity'],
				],
				body: makeChunkedStream(tailChunks).stream,
			};
		},
	};

	const response = {
		status: 200,
		statusText: 'OK',
		headers: [
			['Accept-Ranges', 'bytes'],
			['Content-Length', String(totalSize)],
			['ETag', '"strong-1"'],
		],
		body: first.stream,
	};

	const reqHeaders = [
		['X-Test', '1'],
		['Range', 'bytes=0-10'],
		['If-Range', '"old"'],
	];
	const out = resumableBody(transport, remote, 'GET', reqHeaders, response);
	assert.notEqual(out, response.body);

	for (let i = 0; i < 50 && !first.getCancelledReason(); i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.equal(first.getCancelledReason(), 'the reader fell behind');

	const all = await readAll(out);
	assert.equal(all.byteLength, totalSize);
	assert.equal(resumeCalls.length, 1);
	assert.equal(resumeCalls[0].method, 'GET');
	assert.deepEqual(resumeCalls[0].headers, [
		['X-Test', '1'],
		['Range', `bytes=${BUFFER_MAX}-${totalSize - 1}`],
		['If-Range', '"strong-1"'],
	]);
	assert.equal(all[0], 1);
	assert.equal(all[BUFFER_MAX - 1], firstChunkCount);
	assert.equal(all[BUFFER_MAX], firstChunkCount + 1);
	assert.equal(all[totalSize - 1], Math.ceil(totalSize / chunkSize));
});

test('resumableBody: errors stream when resumed response validator changes', async () => {
	const { resumableBody, BUFFER_MAX, RESUME_MIN } = await bundleAndImport(
		'src/transport/resumableBody.ts',
	);
	const remote = new URL('https://example.test/changed.bin');
	const totalSize = BUFFER_MAX + RESUME_MIN + 1024;
	const first = makeChunkedStream([new Uint8Array(BUFFER_MAX)]);
	const transport = {
		async request() {
			return {
				status: 206,
				statusText: 'Partial Content',
				headers: [
					[
						'Content-Range',
						`bytes ${BUFFER_MAX}-${totalSize - 1}/${totalSize}`,
					],
					['ETag', '"different"'],
				],
				body: makeChunkedStream([new Uint8Array(10)]).stream,
			};
		},
	};
	const response = {
		status: 200,
		statusText: 'OK',
		headers: [
			['Accept-Ranges', 'bytes'],
			['Content-Length', String(totalSize)],
			['ETag', '"original"'],
		],
		body: first.stream,
	};
	const out = resumableBody(transport, remote, 'GET', [], response);
	await assert.rejects(
		() => readAll(out),
		/the resource changed while it was read/,
	);
});

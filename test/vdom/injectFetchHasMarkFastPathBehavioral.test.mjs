import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHasMark() {
	const src = fs.readFileSync('src/inject/modules/Fetch.ts', 'utf8');
	const start = src.indexOf('const isMetricWs =');
	const markFn = src.indexOf('function hasMark(', start);
	const end = src.indexOf('\n/**', src.indexOf('return false;', markFn));
	assert.ok(start !== -1 && markFn !== -1 && end > markFn);
	const snippet = `const EMPTY = []; const SERVER_TIMING_ARG = ['server-timing']; const nativeResponseHeaders = Object.getOwnPropertyDescriptor(Response.prototype, 'headers').get; const nativeHeadersGet = Headers.prototype.get;\n${src.slice(start, end)}\nexport { hasMark };\n`;
	const result = await esbuild.build({
		stdin: {
			contents: snippet,
			loader: 'ts',
			resolveDir: process.cwd(),
			sourcefile: 'fetch-has-mark.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('Fetch hasMark fast path matches Server-Timing metric names without false substring hits', async () => {
	const { hasMark } = await loadHasMark();
	const mark = 'stomp-opaque';
	const res = (timing) =>
		new Response(
			'',
			timing === null ? {} : { headers: { 'server-timing': timing } },
		);

	assert.equal(hasMark(res(null), mark), false);
	assert.equal(hasMark(res(''), mark), false);
	assert.equal(
		hasMark(res('cdn-cache;desc=HIT, edge;dur=12.4, origin;dur=48.2'), mark),
		false,
	);
	assert.equal(hasMark(res('stomp-opaque'), mark), true);
	assert.equal(
		hasMark(res('stomp-opaque, cdn-cache;desc=HIT, edge;dur=12.4'), mark),
		true,
	);
	assert.equal(
		hasMark(res('cdn-cache;desc=HIT, edge;dur=12.4, stomp-opaque;dur=0'), mark),
		true,
	);
	assert.equal(
		hasMark(res('x-stomp-opaque-2;dur=1, other;desc=stomp-opaque'), mark),
		false,
	);
	assert.equal(
		hasMark(res('cdn-cache;dur=1, \u00a0stomp-opaque\u00a0;dur=0'), mark),
		true,
	);
	assert.equal(hasMark({}, mark), false);
});

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-router-entry.mjs`;
const bundle = `${outDir}server-router.mjs`;

writeFileSync(
	entry,
	`export { default as Router, json, jsonAPI } from ${JSON.stringify(`${root}src/server/Router.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { Router, json, jsonAPI } = await import(pathToFileURL(bundle).href);

test('Router indexes literal prefixes, strips cache/sri marks, and handles errors', async () => {
	const r = new Router('/stomp/1/');
	r.routes.set(
		/^\/binary\/(.+)$/,
		(_req, url) => new Response(`bin:${url}`, { status: 200 }),
	);
	r.routes.set(/^\/html\/(.+)$/, () => {
		throw new Error('boom');
	});
	r.routes.set(/^\/reported\/(.+)$/, () => {
		const err = new Error('net fail');
		err.stompReported = true;
		throw err;
	});
	r.routes.set(/^\/custom\/(.+)$/, () => {
		const err = new Error('gone');
		err.status = 410;
		throw err;
	});

	assert.equal(
		r.willRoute('https://host.example/stomp/1/binary;m=abc;sri=256-x/file.js'),
		true,
	);
	const matched = r.match(
		'https://host.example/stomp/1/binary;m=abc;sri=256-x/file.js?q=1#h',
	);
	assert.equal(matched?.url, '/binary/file.js');

	const okRes = await r.route(
		new Request('https://host.example/stomp/1/binary;m=abc/file.js'),
	);
	assert.equal(okRes.status, 200);
	assert.equal(await okRes.text(), 'bin:/binary/file.js');

	const notFound = await r.route(
		new Request('https://host.example/stomp/1/unknown/x'),
	);
	assert.equal(notFound.status, 404);

	const reported = await r.route(
		new Request('https://host.example/stomp/1/reported/x'),
	);
	assert.equal(reported.type, 'error');

	const custom = await r.route(
		new Request('https://host.example/stomp/1/custom/x'),
	);
	assert.equal(custom.status, 410);

	const origErr = console.error;
	console.error = () => {};
	try {
		const errRes = await r.route(
			new Request('https://host.example/stomp/1/html/x'),
		);
		assert.equal(errRes.status, 500);
	} finally {
		console.error = origErr;
	}
});

test('json and jsonAPI validate arguments and serialize undefined as null', async () => {
	const j = json(200, undefined);
	assert.equal(j.headers.get('content-type'), 'application/json');
	assert.equal(await j.json(), null);

	const api = jsonAPI((a, b) => {
		if (a === 'throw') throw new Error('bad');
		return a + b;
	});

	assert.equal(
		(
			await api(
				new Request('https://host.example/api', { method: 'POST', body: '{' }),
			)
		).status,
		400,
	);
	assert.equal(
		(
			await api(
				new Request('https://host.example/api', {
					method: 'POST',
					body: JSON.stringify({ not: 'array' }),
				}),
			)
		).status,
		400,
	);
	const ok = await api(
		new Request('https://host.example/api', {
			method: 'POST',
			body: JSON.stringify([2, 3]),
		}),
	);
	assert.equal(ok.status, 200);
	assert.equal(await ok.json(), 5);
	const fail = await api(
		new Request('https://host.example/api', {
			method: 'POST',
			body: JSON.stringify(['throw', 1]),
		}),
	);
	assert.equal(fail.status, 500);
});

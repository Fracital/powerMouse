import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-remoteext-mime-entry.mjs`;
const bundle = `${outDir}server-remoteext-mime.mjs`;

writeFileSync(
	entry,
	`export { serveExtensions, RemoteExtensions } from ${JSON.stringify(`${root}src/server/remoteExtensions.ts`)};
export { mimeOf } from ${JSON.stringify(`${root}src/server/extensions/store.ts`)};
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

const { serveExtensions, RemoteExtensions, mimeOf } = await import(
	pathToFileURL(bundle).href
);

test('mimeOf resolves known extension MIME types case-insensitively and defaults safely', () => {
	assert.equal(mimeOf('popup/index.HTML'), 'text/html; charset=utf-8');
	assert.equal(mimeOf('scripts/bg.mjs'), 'text/javascript; charset=utf-8');
	assert.equal(mimeOf('assets/logo.svg'), 'image/svg+xml');
	assert.equal(mimeOf('dir.with.dot/noext'), 'application/octet-stream');
	assert.equal(mimeOf('trailing.'), 'application/octet-stream');
	assert.equal(mimeOf('file.unknown'), 'application/octet-stream');
});

test('serveExtensions and RemoteExtensions exchange any flag, shell, script, and api responses', async () => {
	let hasAny = false;
	let notify = null;
	const server = {
		any: () => hasAny,
		ready: async () => {},
		onChange: (listener) => {
			notify = listener;
			return () => {
				notify = null;
			};
		},
		shell: async (_doc, runtime, access) => ({
			html: `<script src="${runtime}" data-access="${access}"></script>`,
			isolated: false,
		}),
		script: async (url, origin) => ({
			status: 200,
			type: 'text/javascript',
			cache: 'max-age=60',
			body: `/*${url}:${origin ?? ''}*/`,
		}),
		api: async (body, client) => ({
			status: 200,
			type: 'application/json',
			cache: null,
			body: JSON.stringify({ echo: body, client }),
		}),
	};

	const ch = new MessageChannel();
	serveExtensions(ch.port2, async () => server);

	const remote = new RemoteExtensions();
	assert.equal(remote.any, true); // unknown until hub responds
	remote.bind(ch.port1);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(remote.any, false);

	hasAny = true;
	notify?.();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(remote.any, true);

	const scriptRes = await remote.script(
		'https://host.example/extcs/a.js',
		'https://site.example',
	);
	assert.equal(scriptRes.status, 200);
	assert.equal(scriptRes.headers.get('cache-control'), 'max-age=60');
	assert.ok((await scriptRes.text()).includes('https://site.example'));

	const getApi = await remote.api(
		new Request('https://host.example/extapi', { method: 'GET' }),
		'c1',
	);
	assert.equal(getApi.status, 405);

	const postApi = await remote.api(
		new Request('https://host.example/extapi', {
			method: 'POST',
			body: '{"op":"ping"}',
		}),
		'c1',
	);
	assert.equal(postApi.status, 200);
	assert.deepEqual(await postApi.json(), {
		echo: '{"op":"ping"}',
		client: 'c1',
	});

	// Malformed messages ignored without error
	ch.port1.postMessage(null);
	ch.port1.postMessage({ call: 'bad', args: [] });

	ch.port1.close();
	ch.port2.close();
});

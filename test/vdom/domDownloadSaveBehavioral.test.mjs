import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleDownloadSave() {
	const entry = `
		export { saveDownload } from './src/inject/dom/downloadSave.ts';
		export { default as StompURL } from './src/StompURL.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\/loadGrants$/ }, () => ({
						path: 'stub-load',
						namespace: 'stub-load',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-load' }, () => ({
						contents: `
							export async function loadFetch(client, _url, kind) {
								return client._respond(kind);
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `export function scopePrefix() { return 'https://proxy.test/stomp/'; }`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

async function runSave(StompURL, { url, named = '', disposition = null }) {
	const codec = {
		encode: (s) => encodeURIComponent(s),
		decode: (s) => decodeURIComponent(s),
	};
	const base = new StompURL(url, codec, '/stomp/k1/');
	const revoked = [];
	const timers = [];
	const anchors = [];
	let seenKind;

	const client = {
		url: base,
		_respond(kind) {
			seenKind = kind;
			return {
				headers: new Headers(
					disposition ? { 'content-disposition': disposition } : {},
				),
				blob: async () => new Blob(['data']),
			};
		},
		global: {
			URL: {
				createObjectURL: () => 'blob:https://proxy.test/dl-1',
				revokeObjectURL: (u) => revoked.push(u),
			},
			document: {
				createElement(tag) {
					assert.equal(tag, 'a');
					const a = {
						download: '',
						href: '',
						clicked: false,
						click() {
							this.clicked = true;
						},
					};
					anchors.push(a);
					return a;
				},
			},
			setTimeout(fn, delay) {
				timers.push({ fn, delay });
			},
		},
	};

	return {
		client,
		anchors,
		timers,
		revoked,
		getKind: () => seenKind,
		targetUrl: new URL(url),
		named,
	};
}

test('saveDownload picks name from explicit arg, Content-Disposition, pathname, or fallback', async () => {
	const { saveDownload, StompURL } = await bundleDownloadSave();

	// 1. Explicit named overrides Content-Disposition and pathname.
	{
		const s = await runSave(StompURL, {
			url: 'https://app.test/files/raw.bin',
			named: 'custom.txt',
			disposition: 'attachment; filename="ignored.txt"',
		});
		await saveDownload(s.client, s.targetUrl, s.named);
		assert.equal(s.getKind(), 'download');
		assert.equal(s.anchors[0].download, 'custom.txt');
		assert.equal(s.anchors[0].href, 'blob:https://proxy.test/dl-1');
		assert.equal(s.anchors[0].clicked, true);
		assert.equal(s.timers[0].delay, 60000);
		s.timers[0].fn();
		assert.deepEqual(s.revoked, ['blob:https://proxy.test/dl-1']);
	}

	// 2. RFC 5987 filename* takes precedence over plain filename.
	{
		const s = await runSave(StompURL, {
			url: 'https://app.test/files/raw.bin',
			disposition:
				'attachment; filename="plain.txt"; filename*=UTF-8\'\'hello%20world.pdf',
		});
		await saveDownload(s.client, s.targetUrl, s.named);
		assert.equal(s.anchors[0].download, 'hello world.pdf');
	}

	// 3. Plain filename= fallback.
	{
		const s = await runSave(StompURL, {
			url: 'https://app.test/files/raw.bin',
			disposition: 'attachment; filename="report.csv"',
		});
		await saveDownload(s.client, s.targetUrl, s.named);
		assert.equal(s.anchors[0].download, 'report.csv');
	}

	// 4. URL pathname decoded fallback.
	{
		const s = await runSave(StompURL, {
			url: 'https://app.test/files/my%20doc.zip',
		});
		await saveDownload(s.client, s.targetUrl, s.named);
		assert.equal(s.anchors[0].download, 'my doc.zip');
	}

	// 5. Trailing slash falls back to 'download'.
	{
		const s = await runSave(StompURL, {
			url: 'https://app.test/files/',
		});
		await saveDownload(s.client, s.targetUrl, s.named);
		assert.equal(s.anchors[0].download, 'download');
	}
});

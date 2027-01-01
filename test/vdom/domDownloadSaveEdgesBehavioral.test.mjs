import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadDownloadSave() {
	const stubPlugin = {
		name: 'download-save-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\.\/\.\.\/routeURL$/ }, () => ({
				path: 'route-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^route-stub$/, namespace: 'stub' }, () => ({
				contents:
					'export function routeBinary(u) { return "/stomp/id/binary/" + u.url.pathname; }',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\.\/\.\.\/StompURL$/ }, () => ({
				path: 'stomp-url-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^stomp-url-stub$/, namespace: 'stub' }, () => ({
				contents:
					'export default class StompURL { constructor(url) { this.url = url; } static from(url) { return new StompURL(url); } }',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\.\/modules\/Unroute$/ }, () => ({
				path: 'unroute-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^unroute-stub$/, namespace: 'stub' }, () => ({
				contents:
					'export function scopePrefix() { return "https://proxy.example/stomp/"; }',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/loadGrants$/ }, () => ({
				path: 'grants-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^grants-stub$/, namespace: 'stub' }, () => ({
				contents:
					'export async function loadFetch(client, href, kind, init) { return client._fetch(href, kind, init); }',
				loader: 'js',
			}));
		},
	};
	const entry = path.join(ROOT, 'src/inject/dom/downloadSave.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { saveDownload } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [stubPlugin],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/dom/downloadSave.ts resolves download filename precedence and revokes blob URLs', async () => {
	const { saveDownload } = await loadDownloadSave();

	const run = async (urlStr, named, disposition) => {
		const clicks = [];
		const revoked = [];
		const timers = [];
		let fetchArgs = null;
		const client = {
			url: { url: new URL('https://a.example/') },
			_fetch: async (href, kind, init) => {
				fetchArgs = { href, kind, init };
				const headers = disposition
					? { 'content-disposition': disposition }
					: undefined;
				return new Response('bytes', { headers });
			},
			global: {
				URL: {
					createObjectURL: () => 'blob:https://proxy.example/1',
					revokeObjectURL: (u) => revoked.push(u),
				},
				document: {
					createElement: () => ({
						download: '',
						href: '',
						click() {
							clicks.push({ download: this.download, href: this.href });
						},
					}),
				},
				setTimeout: (fn, ms) => {
					timers.push({ fn, ms });
					return timers.length;
				},
			},
		};
		await saveDownload(client, new URL(urlStr), named);
		assert.equal(fetchArgs.kind, 'download');
		assert.deepEqual(fetchArgs.init, { credentials: 'include' });
		assert.equal(clicks.length, 1);
		assert.equal(clicks[0].href, 'blob:https://proxy.example/1');
		assert.equal(timers.length, 1);
		assert.equal(timers[0].ms, 60000);
		timers[0].fn();
		assert.deepEqual(revoked, ['blob:https://proxy.example/1']);
		return clicks[0].download;
	};

	// Explicit named argument wins
	assert.equal(
		await run(
			'https://a.example/files/raw.txt',
			'explicit.txt',
			'attachment; filename="header.txt"',
		),
		'explicit.txt',
	);

	// filename* wins over plain filename
	assert.equal(
		await run(
			'https://a.example/files/raw.txt',
			'',
			'attachment; filename="plain.txt"; filename*=UTF-8\'\'ext%20name.txt',
		),
		'ext name.txt',
	);

	// Invalid percent-encoding in filename* falls back to plain filename
	assert.equal(
		await run(
			'https://a.example/files/raw.txt',
			'',
			'attachment; filename="fallback.txt"; filename*=UTF-8\'\'%ZZ',
		),
		'fallback.txt',
	);

	// Unquoted plain filename
	assert.equal(
		await run(
			'https://a.example/files/raw.txt',
			'',
			'attachment; filename=unquoted.bin; size=10',
		),
		'unquoted.bin',
	);

	// Pathname fallback decodes percent-encoding, keeps invalid escapes
	assert.equal(
		await run('https://a.example/files/my%20doc.pdf', '', null),
		'my doc.pdf',
	);
	assert.equal(
		await run('https://a.example/files/%ZZ.bin', '', null),
		'%ZZ.bin',
	);

	// Trailing slash pathname falls back to 'download'
	assert.equal(await run('https://a.example/files/', '', null), 'download');
});

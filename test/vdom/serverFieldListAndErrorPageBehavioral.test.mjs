import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { fieldList } from './src/server/fieldList.ts';
				export {
					isDocumentDestination,
					errorReportScript,
					hostErrorPage,
				} from './src/server/errorPage.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('fieldList preserves duplicate Set-Cookie headers and combines others', async () => {
	const { fieldList } = await loadModules();
	const headers = new Headers();
	headers.append('Set-Cookie', 'a=1');
	headers.append('Set-Cookie', 'b=2');
	headers.append('X-Test', 'one');
	headers.append('X-Test', 'two');

	assert.deepEqual(fieldList(headers), [
		['set-cookie', 'a=1'],
		['set-cookie', 'b=2'],
		['x-test', 'one, two'],
	]);
});

test('errorPage escapes script literals, handles report script, and rejects cross-origin pages', async () => {
	const { isDocumentDestination, errorReportScript, hostErrorPage } =
		await loadModules();

	assert.equal(isDocumentDestination('document'), true);
	assert.equal(isDocumentDestination('iframe'), true);
	assert.equal(isDocumentDestination('frame'), true);
	assert.equal(isDocumentDestination('script'), false);

	const report = errorReportScript('https://ex.com/</script>', 'cid-1');
	assert.equal(report.includes('</script><script>'), false);
	assert.match(report, /\\u003c\/script\\u003e/);
	assert.match(report, /cid-1/);

	const origLocation = globalThis.location;
	const origFetch = globalThis.fetch;
	let fetches = 0;
	globalThis.location = { origin: 'https://proxy.example' };
	globalThis.fetch = async () => {
		fetches++;
		return new Response('<html><head><title>Oops</title></head></html>', {
			status: 200,
		});
	};
	try {
		const cross = await hostErrorPage(
			{ errorPage: 'https://evil.example/err.html' },
			{ url: 'https://ex.com/', status: 502, error: 'boom', kind: 'network' },
		);
		assert.equal(cross, null);
		assert.equal(fetches, 0);

		const same = await hostErrorPage(
			{ errorPage: '/err.html', names: { error: 'myErr' } },
			{
				url: 'https://ex.com/</script>',
				status: 502,
				error: '<b>fail</b>',
				kind: 'network',
			},
			{ client: 'c-42' },
		);
		assert.ok(same);
		assert.equal(same.status, 502);
		assert.equal(same.headers.get('cache-control'), 'no-store');
		assert.equal(fetches, 1);
		const html = await same.text();
		assert.match(html, /globalThis\["myErr"\]/);
		assert.match(html, /\\u003cb\\u003efail\\u003c\/b\\u003e/);
		assert.match(html, /c-42/);
	} finally {
		globalThis.location = origLocation;
		globalThis.fetch = origFetch;
	}
});

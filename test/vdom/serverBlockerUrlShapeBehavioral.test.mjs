import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const result = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('urlShape fastCanonicalHost and fastCanonicalOrigin match URL for blocker #fetchOk cases', async () => {
	const { fastCanonicalHost, fastCanonicalOrigin } = await loadUrlShape();
	const own = 'https://proxy.example';
	const urls = [
		'https://easylist.to/easylist/easylist.txt',
		'http://example.com/path?a=1#h',
		'https://EXAMPLE.COM/list.txt',
		'https://example.com:8443/list.txt',
		'https://xn--bcher-kva.example/list.txt',
		'https://127.0.0.1/list.txt',
		'/stomp/adblock-snapshot.dat.gz',
		'https://proxy.example/stomp/adblock-snapshot.dat.gz',
	];
	for (const url of urls) {
		const parsed = new URL(url, own);
		const fastHost = fastCanonicalHost(url);
		if (fastHost !== null) assert.equal(fastHost, parsed.hostname);
		const resolvedOrigin = fastCanonicalOrigin(url) ?? new URL(url, own).origin;
		assert.equal(resolvedOrigin, parsed.origin);
	}
	assert.equal(
		fastCanonicalHost('https://xn--bcher-kva.example/list.txt'),
		null,
	);
	assert.equal(
		fastCanonicalOrigin('https://xn--bcher-kva.example/list.txt'),
		null,
	);
	assert.equal(fastCanonicalOrigin('/stomp/adblock-snapshot.dat.gz'), null);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const result = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('all new URL().origin sites in server/extensions guard with fastCanonicalOrigin', () => {
	const regSrc = fs.readFileSync('src/server/extensions/registry.ts', 'utf8');
	assert.equal(regSrc.includes('url ? new URL(url).origin : null'), false);
	assert.match(regSrc, /url \? fastCanonicalOrigin\(url\) : null/);
	assert.match(regSrc, /let origin = fastCanonicalOrigin\(url\);/);

	const serveSrc = fs.readFileSync('src/server/extensions/serve.ts', 'utf8');
	assert.match(serveSrc, /const fast = fastCanonicalOrigin\(referer\);/);

	const webstoreSrc = fs.readFileSync(
		'src/server/extensions/webstore.ts',
		'utf8',
	);
	assert.match(webstoreSrc, /const fast = fastCanonicalOrigin\(url\);/);
});

test('fastCanonicalOrigin matches new URL().origin across default, port, and invalid inputs', async () => {
	const { fastCanonicalOrigin } = await loadUrlShape();
	const cases = [
		'https://example.com/path?a=1#h',
		'http://sub.example.org/x',
		'https://example.com:8443/p',
		'https://example.com:443/p',
		'http://user:pass@example.com/',
		'not a url',
	];
	for (const input of cases) {
		const fast = fastCanonicalOrigin(input);
		if (fast !== null) {
			assert.equal(fast, new URL(input).origin, `mismatch on ${input}`);
		}
	}
	assert.equal(
		fastCanonicalOrigin('https://example.com/path?a=1#h'),
		'https://example.com',
	);
	assert.equal(
		fastCanonicalOrigin('http://sub.example.org/x'),
		'http://sub.example.org',
	);
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseCookie } = await loadModule('src/server/Cookies.ts');
const url = new URL('https://site.example/app');
const publicSuffix = () => 'site.example';

describe('src/server/Cookies parseCookie ASCII guard', () => {
	test('handles printable ASCII with tabs, CR/LF, NUL, UTF-8, raw bytes, and control chars', () => {
		const ascii = parseCookie('a=1\t2; Path=/', url, publicSuffix, {
			source: 'http',
		});
		assert.equal(ascii?.name, 'a');
		assert.equal(ascii?.value, '1\t2');

		const crlf = parseCookie('a=ok\r\n; Secure', url, publicSuffix, {
			source: 'http',
		});
		assert.equal(crlf?.value, 'ok');
		assert.equal(crlf?.secure, false);

		const nul = parseCookie('a=x\0y', url, publicSuffix, { source: 'http' });
		assert.equal(nul?.value, 'x y');

		const utf8 = parseCookie('u=caf\u00c3\u00a9', url, publicSuffix, {
			source: 'http',
		});
		assert.equal(utf8?.value, 'caf\u00e9');
		assert.equal(Boolean(utf8?.bytes), false);

		const rawBytes = parseCookie('r=\u00ff', url, publicSuffix, {
			source: 'http',
		});
		assert.equal(rawBytes?.value, '\u00ff');
		assert.equal(rawBytes?.bytes, true);

		assert.equal(
			parseCookie('a=x\x01y', url, publicSuffix, { source: 'http' }),
			null,
		);
		assert.equal(
			parseCookie('a=x\x7fy', url, publicSuffix, { source: 'script' }),
			null,
		);
	});
});

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadEnv() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/realm/environment.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('VirtualCookieJar: rejects HttpOnly from JS and SameSite=None without Secure', async () => {
	const { VirtualCookieJar } = await loadEnv();
	const jar = new VirtualCookieJar();
	const httpsUrl = new URL('https://a.example/app');
	const httpUrl = new URL('http://a.example/app');

	// E2157: document.cookie (fromHttp=false) must ignore HttpOnly cookies entirely
	jar.setCookie('sec=999; HttpOnly', httpsUrl, false);
	assert.equal(jar.getCookieHeader(httpsUrl, false), '');
	assert.equal(jar.getCookieHeader(httpsUrl), '');

	// Case-insensitive attribute name
	jar.setCookie('sec2=888; httponly', httpsUrl, false);
	assert.equal(jar.getCookieHeader(httpsUrl, false), '');

	// Existing JS cookie is not overwritten by a rejected JS HttpOnly cookie
	jar.setCookie('sid=123', httpsUrl, false);
	jar.setCookie('sid=999; HttpOnly', httpsUrl, false);
	assert.equal(jar.getCookieHeader(httpsUrl, false), 'sid=123');

	// HTTP Set-Cookie (fromHttp=true) may still set HttpOnly cookies
	jar.setCookie('http_only=ok; HttpOnly', httpsUrl, true);
	assert.equal(jar.getCookieHeader(httpsUrl, false), 'sid=123');
	assert.equal(jar.getCookieHeader(httpsUrl), 'sid=123; http_only=ok');

	// E2158: SameSite=None without Secure is rejected for both JS and HTTP
	jar.setCookie('ss_js=1; SameSite=None', httpsUrl, false);
	jar.setCookie('ss_http=1; SameSite=None', httpsUrl, true);
	jar.setCookie('ss_insecure=1; SameSite=None; Secure', httpUrl, true);
	assert.equal(jar.getCookieHeader(httpsUrl), 'sid=123; http_only=ok');
	assert.equal(jar.getCookieHeader(httpUrl), 'sid=123; http_only=ok');

	// SameSite=None with Secure on HTTPS succeeds
	jar.setCookie('ss_ok=1; SameSite=None; Secure', httpsUrl, false);
	assert.equal(jar.getCookieHeader(httpsUrl, false), 'sid=123; ss_ok=1');
	assert.equal(jar.getCookieHeader(httpsUrl), 'sid=123; http_only=ok; ss_ok=1');
});

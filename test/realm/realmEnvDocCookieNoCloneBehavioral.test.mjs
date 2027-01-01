import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('RealmEnvironment getDocumentCookie and setDocumentCookie track navigation and ignore disposed writes', async () => {
	const { RealmEnvironment } = await loadModule('src/realm/environment.ts');
	const env = new RealmEnvironment({ url: 'https://sub.example.com/a/b' });

	env.setDocumentCookie('root=1; Path=/');
	env.setDocumentCookie('scoped=2; Path=/a; HttpOnly');
	assert.equal(env.getDocumentCookie(), 'scoped=2; root=1');

	// Navigating to another path updates cookie scoping immediately.
	env.location.assign('https://sub.example.com/other');
	assert.equal(env.getDocumentCookie(), 'root=1');

	// Disposing blocks subsequent writes.
	env.dispose();
	env.setDocumentCookie('after=3; Path=/');
	assert.equal(env.getDocumentCookie(), 'root=1');
});

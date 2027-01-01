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

test('RealmEnvironment.checkCSP tracks location navigation without cloning URL', async () => {
	const { RealmEnvironment } = await loadModule('src/realm/environment.ts');
	const env = new RealmEnvironment({
		url: 'https://example.com/page',
		csp: "default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self' https://api.example.com",
	});

	assert.equal(
		env.checkCSP({
			directive: 'connect-src',
			url: 'https://api.example.com/data',
		}),
		true,
	);
	assert.equal(
		env.checkCSP({ directive: 'connect-src', url: 'https://evil.test/data' }),
		false,
	);
	assert.equal(
		env.checkCSP({ directive: 'script-src-elem', text: 'var x = 1;' }),
		true,
	);
	assert.equal(env.checkCSP({ directive: 'connect-src', url: '/local' }), true);

	// Navigating updates what 'self' resolves to.
	env.location.assign('https://other.example/home');
	assert.equal(
		env.checkCSP({
			directive: 'connect-src',
			url: 'https://example.com/api',
		}),
		false,
	);
	assert.equal(
		env.checkCSP({
			directive: 'connect-src',
			url: 'https://other.example/api',
		}),
		true,
	);
});

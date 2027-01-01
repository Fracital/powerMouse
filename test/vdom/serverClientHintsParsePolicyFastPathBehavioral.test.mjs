import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadClientHints() {
	const entry = path.join(ROOT, 'src/server/clientHints.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { parsePermissionsPolicy } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/server/clientHints.ts parsePermissionsPolicy matches structured dictionary edge cases', async () => {
	const { parsePermissionsPolicy } = await loadClientHints();

	assert.equal(parsePermissionsPolicy(null).size, 0);
	assert.equal(parsePermissionsPolicy('').size, 0);

	const parsed = parsePermissionsPolicy(
		'geolocation=(self "https://a.example" "https://*.b.example"), ' +
			'camera=*, ' +
			'microphone=(), ' +
			'usb=("https://c.example");param=1, ' +
			'INVALID=*, ' +
			'no-equals, ' +
			'ch-ua-model=(self "https://d.example"), ' +
			'autoplay=self;report-to=default',
	);

	assert.deepEqual(parsed.get('geolocation'), {
		all: false,
		self: true,
		origins: ['https://a.example', 'https://*.b.example'],
	});
	assert.deepEqual(parsed.get('camera'), {
		all: true,
		self: false,
		origins: [],
	});
	assert.deepEqual(parsed.get('microphone'), {
		all: false,
		self: false,
		origins: [],
	});
	assert.deepEqual(parsed.get('usb'), {
		all: false,
		self: false,
		origins: ['https://c.example'],
	});
	assert.equal(parsed.has('INVALID'), false);
	assert.equal(parsed.has('no-equals'), false);
	assert.deepEqual(parsed.get('ch-ua-model'), {
		all: false,
		self: true,
		origins: ['https://d.example'],
	});
	assert.deepEqual(parsed.get('autoplay'), {
		all: false,
		self: true,
		origins: [],
	});

	// Quoted string with comma does not split the member, and unterminated quote skips bare quote
	const tricky = parsePermissionsPolicy(
		'feature-a=("https://e.example" "unterminated), feature-b=self',
	);
	assert.deepEqual(tricky.get('feature-a'), {
		all: false,
		self: false,
		origins: ['https://e.example'],
	});
});

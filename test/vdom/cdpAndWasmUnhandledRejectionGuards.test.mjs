import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('CDPBridge, wasmModules, and js2wasmLoader guard async rejections and parsed meta shape', () => {
	const cdp = fs.readFileSync(
		new URL('../../src/devtools/CDPBridge.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		cdp,
		/void this\.handleRawMessage\(raw\)\s*\.then\([\s\S]*?\)\s*\.catch\(/,
	);

	const wasm = fs.readFileSync(
		new URL('../../src/vdom/wasmModules.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		wasm,
		/void loadPrecompiledVdomWasmModules\(scope\)\s*\.then\(post\)\s*\.catch\(/,
	);

	const loader = fs.readFileSync(
		new URL('../../src/vdom/js2wasmLoader.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		loader,
		/if \(!meta \|\| typeof meta !== 'object' \|\| !meta\.lifted\)/,
	);
});

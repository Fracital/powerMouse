import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const COMMENT_RE = /<!--(?:>|->|[\s\S]*?(?:--!?>|$))/g;

test('HTML comment regex handles abrupt empty closes and --!> without swallowing tags (E2680)', () => {
	const files = [
		'src/inject/dom/markupPlaces.ts',
		'src/inject/dom/violations.ts',
		'src/prewrite.ts',
		'src/server/edgeBundle.ts',
		'src/direct/index.ts',
	];
	for (const rel of files) {
		const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		assert.equal(
			src.includes('<!--(?:>|->|[\\s\\S]*?(?:--!?>|$))'),
			true,
			`${rel} should use abrupt/bang-aware HTML comment pattern`,
		);
		assert.equal(
			/<!--\[\\s\\S\]\*\?(?:\(\?:-->\|\$\)|-->)/.test(src),
			false,
			`${rel} should not retain legacy comment pattern`,
		);
	}

	const probe = (input) => input.replace(COMMENT_RE, '');
	assert.equal(probe('<!--><script>1</script>'), '<script>1</script>');
	assert.equal(probe('<!---><base href="/">'), '<base href="/">');
	assert.equal(probe('<!--x--!><style>a{}</style>'), '<style>a{}</style>');
	assert.equal(probe('<!-- hidden --><link>'), '<link>');
	assert.equal(probe('<!-- unclosed <script>'), '');
	assert.equal(probe('<!-- a --!><div>ok</div><!-- b -->'), '<div>ok</div>');
});

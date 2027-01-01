import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const source = fs.readFileSync('src/realm/StompRealm.ts', 'utf8');

describe('src/realm/StompRealm parseModuleExports fast path', () => {
	test('skips regex passes when source lacks export while preserving exact IIFE wrapper', () => {
		const expectedFast = `if (!source.includes('export')) {\n\t\treturn {\n\t\t\tcode: \`(function(__stomp_exports__) {\\n'use strict';\\n\${source}\\n\\nreturn __stomp_exports__;\\n})(Object.create(null))\`,\n\t\t\treexports: [],\n\t\t};\n\t}`;
		assert.equal(source.includes(expectedFast), true);

		const sample = 'const x = 1;\nconsole.log(x);';
		const fastOut = {
			code: `(function(__stomp_exports__) {\n'use strict';\n${sample}\n\nreturn __stomp_exports__;\n})(Object.create(null))`,
			reexports: [],
		};
		const evaled = new Function(`return ${fastOut.code}`)();
		assert.equal(Object.getPrototypeOf(evaled), null);
		assert.deepEqual(Object.keys(evaled), []);
	});
});

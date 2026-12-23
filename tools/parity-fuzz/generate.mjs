#!/usr/bin/env node
// Grammar-driven expression generator for js2wasm vs Node differential fuzzing.

export const ARG_POOL = [
	// Numbers
	{ expr: '0', kind: 'num' },
	{ expr: '(-0)', kind: 'negzero' },
	{ expr: '1', kind: 'num' },
	{ expr: '(-1)', kind: 'num' },
	{ expr: '0.5', kind: 'num' },
	{ expr: '(-0.5)', kind: 'num' },
	{ expr: '1.5', kind: 'num' },
	{ expr: '2.5', kind: 'num' },
	{ expr: 'NaN', kind: 'nan' },
	{ expr: 'Infinity', kind: 'inf' },
	{ expr: '(-Infinity)', kind: 'inf' },
	{ expr: '1e21', kind: 'num' },
	{ expr: '1e-7', kind: 'num' },
	{ expr: '1e-300', kind: 'num' },
	{ expr: '2147483647', kind: 'num' },
	{ expr: '(-2147483648)', kind: 'num' },
	{ expr: '9007199254740993', kind: 'num' },
	// Strings
	{ expr: '""', kind: 'str' },
	{ expr: '"0"', kind: 'str' },
	{ expr: '"abc"', kind: 'str' },
	{ expr: '"1e3"', kind: 'str' },
	{ expr: '"0x10"', kind: 'str' },
	{ expr: '" 42 "', kind: 'str' },
	{ expr: '"1_000"', kind: 'str' },
	// Booleans and nullish
	{ expr: 'true', kind: 'bool' },
	{ expr: 'false', kind: 'bool' },
	{ expr: 'null', kind: 'nullish' },
	{ expr: 'undefined', kind: 'nullish' },
	// Objects and collections
	{ expr: '[]', kind: 'arr' },
	{ expr: '[1,2,3]', kind: 'arr' },
	{ expr: '[3,1,2]', kind: 'arr' },
	{ expr: '[,1,,2]', kind: 'sparse' },
	{ expr: '({})', kind: 'obj' },
	{ expr: '({a:1})', kind: 'obj' },
	{ expr: 'new Date(0)', kind: 'date' },
	{ expr: '/a/g', kind: 'regex' },
	{ expr: 'new Map([[1,2]])', kind: 'map' },
	{ expr: 'new Set([1,2])', kind: 'set' },
	{ expr: 'new Uint8Array([1,2,3])', kind: 'ta' },
	{ expr: 'Symbol("x")', kind: 'sym' },
	{ expr: '5n', kind: 'bigint' },
];

function mulberry32(seed) {
	let a = seed >>> 0;
	return function () {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function pick(rng, arr) {
	return arr[Math.floor(rng() * arr.length)];
}

export function generateCases({ max = 750, seed = 42 } = {}) {
	const rng = mulberry32(seed);
	const cases = [];
	const seen = new Set();

	function add(category, surface, shape, expr, mode = 'eval') {
		if (seen.has(expr)) return;
		seen.add(expr);
		cases.push({
			id: cases.length + 1,
			category,
			surface,
			shape,
			expr,
			mode,
		});
	}

	// ---------------------------------------------------------------------------
	// 1. Math.* (0, 1, 2, 3 args; skip Math.random)
	// ---------------------------------------------------------------------------
	const mathFns = [
		'max',
		'min',
		'round',
		'pow',
		'cbrt',
		'clz32',
		'imul',
		'hypot',
		'fround',
		'sign',
		'trunc',
		'log2',
		'log10',
		'expm1',
		'sinh',
		'cosh',
		'tanh',
		'atan2',
		'sqrt',
		'abs',
		'floor',
		'ceil',
	];
	const mathEdge1 = [
		'0',
		'(-0)',
		'(-0.5)',
		'1.5',
		'2.5',
		'NaN',
		'Infinity',
		'(-Infinity)',
		'(-1)',
		'1e-7',
		'2147483647',
		'(-2147483648)',
		'" 42 "',
		'null',
		'undefined',
	];
	for (const fn of mathFns) {
		// 0 args
		add('Math', `Math.${fn}`, `Math.${fn}(<0>)`, `Math.${fn}()`);
		// 1 arg (targeted edge)
		const a1 = pick(rng, mathEdge1);
		add('Math', `Math.${fn}`, `Math.${fn}(<1>)`, `Math.${fn}(${a1})`);
		// 2 args
		const b1 = pick(rng, mathEdge1);
		const b2 = pick(rng, mathEdge1);
		add('Math', `Math.${fn}`, `Math.${fn}(<2>)`, `Math.${fn}(${b1}, ${b2})`);
		// 3 args for variadic / multi-arg check
		if (['max', 'min', 'hypot', 'imul', 'pow', 'atan2'].includes(fn)) {
			const c1 = pick(rng, mathEdge1);
			const c2 = pick(rng, mathEdge1);
			const c3 = pick(rng, mathEdge1);
			add(
				'Math',
				`Math.${fn}`,
				`Math.${fn}(<3>)`,
				`Math.${fn}(${c1}, ${c2}, ${c3})`,
			);
		}
	}
	// Targeted Math edge cases
	add('Math', 'Math.round', 'Math.round(<negzero>)', 'Math.round(-0.5)');
	add('Math', 'Math.max', 'Math.max(<negzero>, <num>)', 'Math.max(-0, 0)');
	add('Math', 'Math.min', 'Math.min(<negzero>, <num>)', 'Math.min(-0, 0)');
	add('Math', 'Math.pow', 'Math.pow(<num>, <inf>)', 'Math.pow(-1, Infinity)');
	add(
		'Math',
		'Math.imul',
		'Math.imul(<num>, <num>)',
		'Math.imul(2147483647, 2)',
	);
	add('Math', 'Math.clz32', 'Math.clz32(<num>)', 'Math.clz32(0)');
	add(
		'Math',
		'Math.hypot',
		'Math.hypot(<num>, <num>, <num>)',
		'Math.hypot(3, 4, 12)',
	);
	add('Math', 'Math.fround', 'Math.fround(<num>)', 'Math.fround(1.337)');
	add(
		'Math',
		'Math.atan2',
		'Math.atan2(<negzero>, <num>)',
		'Math.atan2(-0, -1)',
	);
	add('Math', 'Math.abs', 'Math.abs(<sym>)', 'Math.abs(Symbol("x"))');
	add('Math', 'Math.abs', 'Math.abs(<bigint>)', 'Math.abs(5n)');

	// ---------------------------------------------------------------------------
	// 2. Object.*
	// ---------------------------------------------------------------------------
	add(
		'Object',
		'Object.assign',
		'Object.assign(<obj>, <obj>)',
		'Object.assign({a:1}, {b:2})',
	);
	add(
		'Object',
		'Object.assign',
		'Object.assign(<nullish>, <obj>)',
		'Object.assign(null, {a:1})',
	);
	add(
		'Object',
		'Object.assign',
		'Object.assign(<obj>, <nullish>)',
		'Object.assign({a:1}, null, undefined, {b:2})',
	);
	add('Object', 'Object.keys', 'Object.keys(<obj>)', 'Object.keys({a:1, b:2})');
	add('Object', 'Object.keys', 'Object.keys(<str>)', 'Object.keys("abc")');
	add('Object', 'Object.keys', 'Object.keys(<nullish>)', 'Object.keys(null)');
	add(
		'Object',
		'Object.values',
		'Object.values(<obj>)',
		'Object.values({a:1, b:2})',
	);
	add(
		'Object',
		'Object.values',
		'Object.values(<nullish>)',
		'Object.values(undefined)',
	);
	add(
		'Object',
		'Object.entries',
		'Object.entries(<obj>)',
		'Object.entries({a:1, b:2})',
	);
	add(
		'Object',
		'Object.entries',
		'Object.entries(<nullish>)',
		'Object.entries(null)',
	);
	add(
		'Object',
		'Object.freeze',
		'Object.freeze(<obj>)',
		'(() => { const o = Object.freeze({a:1}); return Object.isFrozen(o); })()',
	);
	add(
		'Object',
		'Object.freeze',
		'Object.freeze(<obj>)+mutate',
		'(() => { "use strict"; const o = Object.freeze({a:1}); o.a = 2; return o.a; })()',
	);
	add(
		'Object',
		'Object.isFrozen',
		'Object.isFrozen(<num>)',
		'Object.isFrozen(1)',
	);
	add(
		'Object',
		'Object.isFrozen',
		'Object.isFrozen(<obj>)',
		'Object.isFrozen({a:1})',
	);
	add(
		'Object',
		'Object.seal',
		'Object.seal(<obj>)',
		'(() => { const o = Object.seal({a:1}); return Object.isSealed(o); })()',
	);
	add(
		'Object',
		'Object.isSealed',
		'Object.isSealed(<num>)',
		'Object.isSealed(1)',
	);
	add(
		'Object',
		'Object.isSealed',
		'Object.isSealed(<obj>)',
		'Object.isSealed({a:1})',
	);
	add(
		'Object',
		'Object.create',
		'Object.create(<nullish>)',
		'Object.getPrototypeOf(Object.create(null))',
	);
	add(
		'Object',
		'Object.create',
		'Object.create(<obj>)',
		'(() => { const p = {x:42}; const o = Object.create(p); return o.x; })()',
	);
	add('Object', 'Object.create', 'Object.create(<num>)', 'Object.create(1)');
	add(
		'Object',
		'Object.getPrototypeOf',
		'Object.getPrototypeOf(<arr>)',
		'Object.getPrototypeOf([]) === Array.prototype',
	);
	add(
		'Object',
		'Object.getPrototypeOf',
		'Object.getPrototypeOf(<nullish>)',
		'Object.getPrototypeOf(null)',
	);
	add(
		'Object',
		'Object.setPrototypeOf',
		'Object.setPrototypeOf(<obj>, <obj>)',
		'(() => { const o = {}; Object.setPrototypeOf(o, {z:9}); return o.z; })()',
	);
	add(
		'Object',
		'Object.setPrototypeOf',
		'Object.setPrototypeOf(<nullish>, <obj>)',
		'Object.setPrototypeOf(null, {})',
	);
	add(
		'Object',
		'Object.defineProperty',
		'Object.defineProperty(<obj>, <str>, <desc>)',
		'(() => { const o = {}; Object.defineProperty(o, "k", { value: 7, enumerable: false }); return [o.k, Object.keys(o).length]; })()',
	);
	add(
		'Object',
		'Object.defineProperty',
		'Object.defineProperty(<num>, <str>, <desc>)',
		'Object.defineProperty(1, "k", { value: 1 })',
	);
	add(
		'Object',
		'Object.getOwnPropertyNames',
		'Object.getOwnPropertyNames(<obj>)',
		'(() => { const o = {}; Object.defineProperty(o, "h", { value: 1, enumerable: false }); return Object.getOwnPropertyNames(o); })()',
	);
	add(
		'Object',
		'Object.getOwnPropertyNames',
		'Object.getOwnPropertyNames(<arr>)',
		'Object.getOwnPropertyNames([1,2])',
	);
	add(
		'Object',
		'Object.getOwnPropertyDescriptor',
		'Object.getOwnPropertyDescriptor(<obj>, <str>)',
		'Object.getOwnPropertyDescriptor({a:1}, "a").writable',
	);
	add(
		'Object',
		'Object.getOwnPropertyDescriptor',
		'Object.getOwnPropertyDescriptor(<obj>, <missing>)',
		'Object.getOwnPropertyDescriptor({a:1}, "b")',
	);
	add(
		'Object',
		'Object.fromEntries',
		'Object.fromEntries(<arr>)',
		'Object.fromEntries([["a",1],["b",2]])',
	);
	add(
		'Object',
		'Object.fromEntries',
		'Object.fromEntries(<map>)',
		'Object.fromEntries(new Map([[1,2]]))',
	);
	add(
		'Object',
		'Object.fromEntries',
		'Object.fromEntries(<nullish>)',
		'Object.fromEntries(null)',
	);
	add('Object', 'Object.is', 'Object.is(<negzero>, <num>)', 'Object.is(-0, 0)');
	add('Object', 'Object.is', 'Object.is(<nan>, <nan>)', 'Object.is(NaN, NaN)');
	add('Object', 'Object.is', 'Object.is(<num>, <num>)', 'Object.is(1, 1)');
	add('Object', 'Object.is', 'Object.is(<obj>, <obj>)', 'Object.is({}, {})');

	// ---------------------------------------------------------------------------
	// 3. Array.prototype.*
	// ---------------------------------------------------------------------------
	add(
		'Array.prototype',
		'Array.prototype.map',
		'Array.prototype.map(<arr>)',
		'[1,2,3].map(x => x * 2)',
	);
	add(
		'Array.prototype',
		'Array.prototype.map',
		'Array.prototype.map(<sparse>)',
		'[,1,,2].map(x => x + 1).length',
	);
	add(
		'Array.prototype',
		'Array.prototype.map',
		'Array.prototype.map(<badcb>)',
		'[1,2].map(null)',
	);
	add(
		'Array.prototype',
		'Array.prototype.filter',
		'Array.prototype.filter(<arr>)',
		'[1,2,3,4].filter(x => x % 2 === 0)',
	);
	add(
		'Array.prototype',
		'Array.prototype.filter',
		'Array.prototype.filter(<sparse>)',
		'[,1,,2].filter(Boolean)',
	);
	add(
		'Array.prototype',
		'Array.prototype.forEach',
		'Array.prototype.forEach(<arr>)',
		'(() => { let s = 0; [1,2,3].forEach((v, i) => { s += v * i; }); return s; })()',
	);
	add(
		'Array.prototype',
		'Array.prototype.every',
		'Array.prototype.every(<arr>)',
		'[2,4,6].every(x => x % 2 === 0)',
	);
	add(
		'Array.prototype',
		'Array.prototype.every',
		'Array.prototype.every(<empty>)',
		'[].every(() => false)',
	);
	add(
		'Array.prototype',
		'Array.prototype.some',
		'Array.prototype.some(<arr>)',
		'[1,3,4].some(x => x % 2 === 0)',
	);
	add(
		'Array.prototype',
		'Array.prototype.some',
		'Array.prototype.some(<empty>)',
		'[].some(() => true)',
	);
	add(
		'Array.prototype',
		'Array.prototype.find',
		'Array.prototype.find(<arr>)',
		'[1,2,3].find(x => x > 1)',
	);
	add(
		'Array.prototype',
		'Array.prototype.find',
		'Array.prototype.find(<miss>)',
		'[1,2,3].find(x => x > 9)',
	);
	add(
		'Array.prototype',
		'Array.prototype.findIndex',
		'Array.prototype.findIndex(<arr>)',
		'[1,2,3].findIndex(x => x > 1)',
	);
	add(
		'Array.prototype',
		'Array.prototype.findIndex',
		'Array.prototype.findIndex(<miss>)',
		'[1,2,3].findIndex(x => x > 9)',
	);
	add(
		'Array.prototype',
		'Array.prototype.findLast',
		'Array.prototype.findLast(<arr>)',
		'[1,2,3,2].findLast(x => x < 3)',
	);
	add(
		'Array.prototype',
		'Array.prototype.findLast',
		'Array.prototype.findLast(<miss>)',
		'[1,2,3].findLast(x => x > 9)',
	);
	add(
		'Array.prototype',
		'Array.prototype.findLastIndex',
		'Array.prototype.findLastIndex(<arr>)',
		'[1,2,3,2].findLastIndex(x => x === 2)',
	);
	add(
		'Array.prototype',
		'Array.prototype.reduce',
		'Array.prototype.reduce(<arr>)',
		'[1,2,3].reduce((a, b) => a + b, 10)',
	);
	add(
		'Array.prototype',
		'Array.prototype.reduce',
		'Array.prototype.reduce(<empty>)',
		'[].reduce((a, b) => a + b)',
	);
	add(
		'Array.prototype',
		'Array.prototype.reduceRight',
		'Array.prototype.reduceRight(<arr>)',
		'["a","b","c"].reduceRight((a, b) => a + b)',
	);
	add(
		'Array.prototype',
		'Array.prototype.reduceRight',
		'Array.prototype.reduceRight(<empty>)',
		'[].reduceRight((a, b) => a + b)',
	);
	add(
		'Array.prototype',
		'Array.prototype.includes',
		'Array.prototype.includes(<nan>)',
		'[1, NaN, 3].includes(NaN)',
	);
	add(
		'Array.prototype',
		'Array.prototype.includes',
		'Array.prototype.includes(<negzero>)',
		'[-0].includes(0)',
	);
	add(
		'Array.prototype',
		'Array.prototype.includes',
		'Array.prototype.includes(<from>)',
		'[1,2,3].includes(1, -2)',
	);
	add(
		'Array.prototype',
		'Array.prototype.indexOf',
		'Array.prototype.indexOf(<nan>)',
		'[1, NaN, 3].indexOf(NaN)',
	);
	add(
		'Array.prototype',
		'Array.prototype.indexOf',
		'Array.prototype.indexOf(<from>)',
		'[1,2,1].indexOf(1, 1)',
	);
	add(
		'Array.prototype',
		'Array.prototype.lastIndexOf',
		'Array.prototype.lastIndexOf(<arr>)',
		'[1,2,1,2].lastIndexOf(1)',
	);
	add(
		'Array.prototype',
		'Array.prototype.lastIndexOf',
		'Array.prototype.lastIndexOf(<from>)',
		'[1,2,1,2].lastIndexOf(1, -3)',
	);
	add(
		'Array.prototype',
		'Array.prototype.at',
		'Array.prototype.at(<neg>)',
		'[10,20,30].at(-1)',
	);
	add(
		'Array.prototype',
		'Array.prototype.at',
		'Array.prototype.at(<oob>)',
		'[10,20,30].at(5)',
	);
	add(
		'Array.prototype',
		'Array.prototype.shift',
		'Array.prototype.shift(<arr>)',
		'(() => { const a = [1,2,3]; return [a.shift(), a]; })()',
	);
	add(
		'Array.prototype',
		'Array.prototype.shift',
		'Array.prototype.shift(<empty>)',
		'[].shift()',
	);
	add(
		'Array.prototype',
		'Array.prototype.unshift',
		'Array.prototype.unshift(<arr>)',
		'(() => { const a = [2,3]; return [a.unshift(0, 1), a]; })()',
	);
	add(
		'Array.prototype',
		'Array.prototype.reverse',
		'Array.prototype.reverse(<arr>)',
		'[1,2,3].reverse()',
	);
	add(
		'Array.prototype',
		'Array.prototype.fill',
		'Array.prototype.fill(<arr>)',
		'[1,2,3,4].fill(9, 1, -1)',
	);
	add(
		'Array.prototype',
		'Array.prototype.copyWithin',
		'Array.prototype.copyWithin(<arr>)',
		'[1,2,3,4,5].copyWithin(0, 3, 5)',
	);
	add(
		'Array.prototype',
		'Array.prototype.copyWithin',
		'Array.prototype.copyWithin(<neg>)',
		'[1,2,3,4,5].copyWithin(-2, -3, -1)',
	);
	add(
		'Array.prototype',
		'Array.prototype.concat',
		'Array.prototype.concat(<arr>)',
		'[1].concat([2,3], 4)',
	);
	add(
		'Array.prototype',
		'Array.prototype.splice',
		'Array.prototype.splice(<arr>)',
		'(() => { const a = [1,2,3,4]; const r = a.splice(1, 2, 9, 8); return [r, a]; })()',
	);
	add(
		'Array.prototype',
		'Array.prototype.splice',
		'Array.prototype.splice(<neg>)',
		'(() => { const a = [1,2,3]; return [a.splice(-1), a]; })()',
	);
	add(
		'Array.prototype',
		'Array.prototype.flat',
		'Array.prototype.flat(<depth>)',
		'[1,[2,[3,[4]]]].flat(2)',
	);
	add(
		'Array.prototype',
		'Array.prototype.flat',
		'Array.prototype.flat(<inf>)',
		'[1,[2,[3]]].flat(Infinity)',
	);
	add(
		'Array.prototype',
		'Array.prototype.flatMap',
		'Array.prototype.flatMap(<arr>)',
		'[1,2,3].flatMap(x => [x, x * 10])',
	);
	add(
		'Array.prototype',
		'Array.prototype.sort',
		'Array.prototype.sort(<default>)',
		'[10, 2, 1, 20].sort()',
	);
	add(
		'Array.prototype',
		'Array.prototype.sort',
		'Array.prototype.sort(<cmp>)',
		'[3,1,2].sort((a, b) => a - b)',
	);
	add(
		'Array.prototype',
		'Array.prototype.join',
		'Array.prototype.join(<sep>)',
		'[1, null, undefined, 2].join("-")',
	);
	add(
		'Array.prototype',
		'Array.prototype.slice',
		'Array.prototype.slice(<neg>)',
		'[1,2,3,4].slice(-3, -1)',
	);
	add(
		'Array.prototype',
		'Array.prototype.keys',
		'Array.prototype.keys(<arr>)',
		'Array.from([10,20].keys())',
	);
	add(
		'Array.prototype',
		'Array.prototype.values',
		'Array.prototype.values(<arr>)',
		'Array.from([10,20].values())',
	);
	add(
		'Array.prototype',
		'Array.prototype.entries',
		'Array.prototype.entries(<arr>)',
		'Array.from([10,20].entries())',
	);

	// ---------------------------------------------------------------------------
	// 4. String.prototype.* & String.*
	// ---------------------------------------------------------------------------
	add(
		'String.prototype',
		'String.prototype.at',
		'String.prototype.at(<neg>)',
		'"abc".at(-1)',
	);
	add(
		'String.prototype',
		'String.prototype.at',
		'String.prototype.at(<oob>)',
		'"abc".at(5)',
	);
	add(
		'String.prototype',
		'String.prototype.charAt',
		'String.prototype.charAt(<num>)',
		'"abc".charAt(1)',
	);
	add(
		'String.prototype',
		'String.prototype.charAt',
		'String.prototype.charAt(<neg>)',
		'"abc".charAt(-1)',
	);
	add(
		'String.prototype',
		'String.prototype.charCodeAt',
		'String.prototype.charCodeAt(<num>)',
		'"abc".charCodeAt(1)',
	);
	add(
		'String.prototype',
		'String.prototype.charCodeAt',
		'String.prototype.charCodeAt(<oob>)',
		'"abc".charCodeAt(9)',
	);
	add(
		'String.prototype',
		'String.prototype.codePointAt',
		'String.prototype.codePointAt(<astral>)',
		'"\\uD83D\\uDE00".codePointAt(0)',
	);
	add(
		'String.prototype',
		'String.prototype.codePointAt',
		'String.prototype.codePointAt(<oob>)',
		'"abc".codePointAt(9)',
	);
	add(
		'String.prototype',
		'String.prototype.concat',
		'String.prototype.concat(<args>)',
		'"a".concat("b", 1, null)',
	);
	add(
		'String.prototype',
		'String.prototype.endsWith',
		'String.prototype.endsWith(<str>)',
		'"abcdef".endsWith("cd", 4)',
	);
	add(
		'String.prototype',
		'String.prototype.endsWith',
		'String.prototype.endsWith(<regex>)',
		'"abc".endsWith(/c/)',
	);
	add(
		'String.prototype',
		'String.prototype.includes',
		'String.prototype.includes(<str>)',
		'"abcdef".includes("cd", 2)',
	);
	add(
		'String.prototype',
		'String.prototype.includes',
		'String.prototype.includes(<regex>)',
		'"abc".includes(/a/)',
	);
	add(
		'String.prototype',
		'String.prototype.indexOf',
		'String.prototype.indexOf(<str>)',
		'"ababa".indexOf("ba", 2)',
	);
	add(
		'String.prototype',
		'String.prototype.lastIndexOf',
		'String.prototype.lastIndexOf(<str>)',
		'"ababa".lastIndexOf("ba", 2)',
	);
	add(
		'String.prototype',
		'String.prototype.match',
		'String.prototype.match(<regex>)',
		'"a1b2".match(/\\d/g)',
	);
	add(
		'String.prototype',
		'String.prototype.match',
		'String.prototype.match(<miss>)',
		'"abc".match(/\\d/)',
	);
	add(
		'String.prototype',
		'String.prototype.matchAll',
		'String.prototype.matchAll(<regex>)',
		'Array.from("a1b2".matchAll(/\\d/g), m => m[0])',
	);
	add(
		'String.prototype',
		'String.prototype.matchAll',
		'String.prototype.matchAll(<nonglobal>)',
		'"a1".matchAll(/\\d/)',
	);
	add(
		'String.prototype',
		'String.prototype.normalize',
		'String.prototype.normalize(<form>)',
		'"e\\u0301".normalize("NFC").length',
	);
	add(
		'String.prototype',
		'String.prototype.normalize',
		'String.prototype.normalize(<bad>)',
		'"abc".normalize("BAD")',
	);
	add(
		'String.prototype',
		'String.prototype.padStart',
		'String.prototype.padStart(<num>, <str>)',
		'"42".padStart(5, "0")',
	);
	add(
		'String.prototype',
		'String.prototype.padEnd',
		'String.prototype.padEnd(<num>, <str>)',
		'"42".padEnd(5, ".")',
	);
	add(
		'String.prototype',
		'String.prototype.repeat',
		'String.prototype.repeat(<num>)',
		'"ab".repeat(3)',
	);
	add(
		'String.prototype',
		'String.prototype.repeat',
		'String.prototype.repeat(<neg>)',
		'"ab".repeat(-1)',
	);
	add(
		'String.prototype',
		'String.prototype.repeat',
		'String.prototype.repeat(<inf>)',
		'"ab".repeat(Infinity)',
	);
	add(
		'String.prototype',
		'String.prototype.replace',
		'String.prototype.replace(<str>, <str>)',
		'"a-b-a".replace("a", "X")',
	);
	add(
		'String.prototype',
		'String.prototype.replace',
		'String.prototype.replace(<regex>, <fn>)',
		'"a1b2".replace(/\\d/g, m => Number(m) * 2)',
	);
	add(
		'String.prototype',
		'String.prototype.replaceAll',
		'String.prototype.replaceAll(<str>, <str>)',
		'"a-b-a".replaceAll("a", "X")',
	);
	add(
		'String.prototype',
		'String.prototype.replaceAll',
		'String.prototype.replaceAll(<nonglobal>)',
		'"a-a".replaceAll(/a/, "X")',
	);
	add(
		'String.prototype',
		'String.prototype.search',
		'String.prototype.search(<regex>)',
		'"abc123".search(/\\d/)',
	);
	add(
		'String.prototype',
		'String.prototype.slice',
		'String.prototype.slice(<neg>)',
		'"abcdef".slice(-4, -1)',
	);
	add(
		'String.prototype',
		'String.prototype.split',
		'String.prototype.split(<str>, <limit>)',
		'"a,b,c,d".split(",", 2)',
	);
	add(
		'String.prototype',
		'String.prototype.split',
		'String.prototype.split(<regex>)',
		'"a1b2c".split(/\\d/)',
	);
	add(
		'String.prototype',
		'String.prototype.startsWith',
		'String.prototype.startsWith(<str>)',
		'"abcdef".startsWith("cd", 2)',
	);
	add(
		'String.prototype',
		'String.prototype.startsWith',
		'String.prototype.startsWith(<regex>)',
		'"abc".startsWith(/a/)',
	);
	add(
		'String.prototype',
		'String.prototype.substring',
		'String.prototype.substring(<swap>)',
		'"abcdef".substring(4, 1)',
	);
	add(
		'String.prototype',
		'String.prototype.substr',
		'String.prototype.substr(<neg>)',
		'"abcdef".substr(-3, 2)',
	);
	add(
		'String.prototype',
		'String.prototype.toLowerCase',
		'String.prototype.toLowerCase(<str>)',
		'"AbC123".toLowerCase()',
	);
	add(
		'String.prototype',
		'String.prototype.toUpperCase',
		'String.prototype.toUpperCase(<str>)',
		'"AbC123".toUpperCase()',
	);
	add(
		'String.prototype',
		'String.prototype.trim',
		'String.prototype.trim(<str>)',
		'"  hi \\t\\n ".trim()',
	);
	add(
		'String.prototype',
		'String.prototype.trimStart',
		'String.prototype.trimStart(<str>)',
		'"  hi  ".trimStart()',
	);
	add(
		'String.prototype',
		'String.prototype.trimEnd',
		'String.prototype.trimEnd(<str>)',
		'"  hi  ".trimEnd()',
	);
	add(
		'String.prototype',
		'String.prototype.localeCompare',
		'String.prototype.localeCompare(<str>)',
		'Math.sign("a".localeCompare("b"))',
	);
	add(
		'String',
		'String.fromCodePoint',
		'String.fromCodePoint(<num>)',
		'String.fromCodePoint(65, 66, 0x1F600).length',
	);
	add(
		'String',
		'String.fromCodePoint',
		'String.fromCodePoint(<bad>)',
		'String.fromCodePoint(-1)',
	);
	add(
		'String',
		'String.raw',
		'String.raw(<template>)',
		'String.raw({ raw: ["a", "b", "c"] }, 1, 2)',
	);

	// ---------------------------------------------------------------------------
	// 5. Number.prototype.* & Number.*
	// ---------------------------------------------------------------------------
	add(
		'Number',
		'Number.prototype.toFixed',
		'Number.prototype.toFixed(<num>)',
		'(1.2345).toFixed(2)',
	);
	add(
		'Number',
		'Number.prototype.toFixed',
		'Number.prototype.toFixed(<oob>)',
		'(1.5).toFixed(-1)',
	);
	add(
		'Number',
		'Number.prototype.toFixed',
		'Number.prototype.toFixed(<oob2>)',
		'(1.5).toFixed(101)',
	);
	add(
		'Number',
		'Number.prototype.toPrecision',
		'Number.prototype.toPrecision(<num>)',
		'(123.456).toPrecision(4)',
	);
	add(
		'Number',
		'Number.prototype.toPrecision',
		'Number.prototype.toPrecision(<oob>)',
		'(1.5).toPrecision(0)',
	);
	add(
		'Number',
		'Number.prototype.toString',
		'Number.prototype.toString(<radix>)',
		'(255).toString(16)',
	);
	add(
		'Number',
		'Number.prototype.toString',
		'Number.prototype.toString(<oob>)',
		'(10).toString(37)',
	);
	add(
		'Number',
		'Number.prototype.toExponential',
		'Number.prototype.toExponential(<num>)',
		'(1234.5).toExponential(2)',
	);
	add(
		'Number',
		'Number.prototype.valueOf',
		'Number.prototype.valueOf(<num>)',
		'(42).valueOf()',
	);
	add(
		'Number',
		'Number.isFinite',
		'Number.isFinite(<num>)',
		'Number.isFinite(1)',
	);
	add(
		'Number',
		'Number.isFinite',
		'Number.isFinite(<str>)',
		'Number.isFinite("1")',
	);
	add(
		'Number',
		'Number.isFinite',
		'Number.isFinite(<inf>)',
		'Number.isFinite(Infinity)',
	);
	add('Number', 'Number.isNaN', 'Number.isNaN(<nan>)', 'Number.isNaN(NaN)');
	add('Number', 'Number.isNaN', 'Number.isNaN(<str>)', 'Number.isNaN("NaN")');
	add(
		'Number',
		'Number.isSafeInteger',
		'Number.isSafeInteger(<maxsafe>)',
		'Number.isSafeInteger(9007199254740991)',
	);
	add(
		'Number',
		'Number.isSafeInteger',
		'Number.isSafeInteger(<unsafe>)',
		'Number.isSafeInteger(9007199254740993)',
	);
	add(
		'Number',
		'Number.isSafeInteger',
		'Number.isSafeInteger(<float>)',
		'Number.isSafeInteger(1.5)',
	);
	add(
		'Number',
		'Number.parseFloat',
		'Number.parseFloat(<str>)',
		'Number.parseFloat(" 42.5px ")',
	);
	add(
		'Number',
		'Number.parseInt',
		'Number.parseInt(<hex>)',
		'Number.parseInt("0x10")',
	);
	add(
		'Number',
		'Number.parseInt',
		'Number.parseInt(<underscore>)',
		'Number.parseInt("1_000")',
	);
	add('Number', 'Number.EPSILON', 'Number.EPSILON', 'Number.EPSILON');
	add(
		'Number',
		'Number.MAX_SAFE_INTEGER',
		'Number.MAX_SAFE_INTEGER',
		'Number.MAX_SAFE_INTEGER',
	);
	add(
		'Number',
		'Number.MIN_SAFE_INTEGER',
		'Number.MIN_SAFE_INTEGER',
		'Number.MIN_SAFE_INTEGER',
	);
	add('Number', 'Number.MAX_VALUE', 'Number.MAX_VALUE', 'Number.MAX_VALUE');
	add('Number', 'Number.MIN_VALUE', 'Number.MIN_VALUE', 'Number.MIN_VALUE');
	add('Number', 'Number.NaN', 'Number.NaN', 'Number.NaN');
	add(
		'Number',
		'Number.POSITIVE_INFINITY',
		'Number.POSITIVE_INFINITY',
		'Number.POSITIVE_INFINITY',
	);
	add(
		'Number',
		'Number.NEGATIVE_INFINITY',
		'Number.NEGATIVE_INFINITY',
		'Number.NEGATIVE_INFINITY',
	);

	// ---------------------------------------------------------------------------
	// 6. JSON
	// ---------------------------------------------------------------------------
	add(
		'JSON',
		'JSON.parse',
		'JSON.parse(<obj>)',
		'JSON.parse(\'{"a":1,"b":[true,null,"x"]}\')',
	);
	add(
		'JSON',
		'JSON.parse',
		'JSON.parse(<reviver>)',
		'JSON.parse(\'{"a":1,"b":2}\', (k, v) => typeof v === "number" ? v * 10 : v)',
	);
	add('JSON', 'JSON.parse', 'JSON.parse(<invalid>)', 'JSON.parse("{bad}")');
	add('JSON', 'JSON.parse', 'JSON.parse(<empty>)', 'JSON.parse("")');
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<obj>)',
		'JSON.stringify({a:1, b:undefined, c:NaN, d:Infinity})',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<space_num>)',
		'JSON.stringify({a:1}, null, 2)',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<space_str>)',
		'JSON.stringify({a:1}, null, "--")',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<replacer_fn>)',
		'JSON.stringify({a:1, b:2}, (k, v) => k === "a" ? undefined : v)',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<replacer_arr>)',
		'JSON.stringify({a:1, b:2, c:3}, ["b", "c"])',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<toJSON>)',
		'JSON.stringify({ a: 1, toJSON() { return { custom: 9 }; } })',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<negzero>)',
		'JSON.stringify(-0)',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<bigint>)',
		'JSON.stringify(5n)',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<circular>)',
		'(() => { const a = {}; a.self = a; return JSON.stringify(a); })()',
	);

	// ---------------------------------------------------------------------------
	// 7. Date
	// ---------------------------------------------------------------------------
	add(
		'Date',
		'Date(str)',
		'new Date(<str>).getTime()',
		'new Date("2020-01-02T03:04:05.678Z").getTime()',
	);
	add(
		'Date',
		'Date(num)',
		'new Date(<num>).getTime()',
		'new Date(0).getTime()',
	);
	add(
		'Date',
		'Date(nan)',
		'new Date(<nan>).getTime()',
		'new Date(NaN).getTime()',
	);
	add(
		'Date',
		'Date.now',
		'Date.now()',
		'typeof Date.now() === "number" && Date.now() > 1700000000000',
	);
	add(
		'Date',
		'Date.UTC',
		'Date.UTC(<args>)',
		'Date.UTC(2020, 0, 2, 3, 4, 5, 678)',
	);
	add(
		'Date',
		'Date.parse',
		'Date.parse(<str>)',
		'Date.parse("2020-01-02T03:04:05.678Z")',
	);
	add('Date', 'Date.parse', 'Date.parse(<bad>)', 'Date.parse("not-a-date")');
	add(
		'Date',
		'Date.prototype.getFullYear',
		'Date.prototype.getFullYear()',
		'new Date(Date.UTC(2020, 5, 15, 12, 0, 0)).getFullYear()',
	);
	add(
		'Date',
		'Date.prototype.getMonth',
		'Date.prototype.getMonth()',
		'new Date(Date.UTC(2020, 5, 15, 12, 0, 0)).getMonth()',
	);
	add(
		'Date',
		'Date.prototype.getDate',
		'Date.prototype.getDate()',
		'new Date(Date.UTC(2020, 5, 15, 12, 0, 0)).getDate()',
	);
	add(
		'Date',
		'Date.prototype.getDay',
		'Date.prototype.getDay()',
		'new Date(Date.UTC(2020, 5, 15, 12, 0, 0)).getDay()',
	);
	add(
		'Date',
		'Date.prototype.getHours',
		'Date.prototype.getHours()',
		'new Date(Date.UTC(2020, 5, 15, 12, 30, 45, 500)).getHours()',
	);
	add(
		'Date',
		'Date.prototype.getMinutes',
		'Date.prototype.getMinutes()',
		'new Date(Date.UTC(2020, 5, 15, 12, 30, 45, 500)).getMinutes()',
	);
	add(
		'Date',
		'Date.prototype.getSeconds',
		'Date.prototype.getSeconds()',
		'new Date(Date.UTC(2020, 5, 15, 12, 30, 45, 500)).getSeconds()',
	);
	add(
		'Date',
		'Date.prototype.getMilliseconds',
		'Date.prototype.getMilliseconds()',
		'new Date(Date.UTC(2020, 5, 15, 12, 30, 45, 500)).getMilliseconds()',
	);
	add(
		'Date',
		'Date.prototype.getTimezoneOffset',
		'Date.prototype.getTimezoneOffset()',
		'new Date(0).getTimezoneOffset()',
	);
	add(
		'Date',
		'Date.prototype.toISOString',
		'Date.prototype.toISOString()',
		'new Date(0).toISOString()',
	);
	add(
		'Date',
		'Date.prototype.toISOString',
		'Date.prototype.toISOString(<invalid>)',
		'new Date(NaN).toISOString()',
	);
	add(
		'Date',
		'Date.prototype.toJSON',
		'Date.prototype.toJSON()',
		'new Date(0).toJSON()',
	);
	add(
		'Date',
		'Date.prototype.toJSON',
		'Date.prototype.toJSON(<invalid>)',
		'new Date(NaN).toJSON()',
	);
	add(
		'Date',
		'Date.prototype.toString',
		'Date.prototype.toString()',
		'new Date(0).toString()',
	);
	add(
		'Date',
		'Date.prototype.toDateString',
		'Date.prototype.toDateString()',
		'new Date(0).toDateString()',
	);
	add(
		'Date',
		'Date.prototype.toUTCString',
		'Date.prototype.toUTCString()',
		'new Date(0).toUTCString()',
	);
	add(
		'Date',
		'Date.prototype.setFullYear',
		'Date.prototype.setFullYear()',
		'(() => { const d = new Date(Date.UTC(2020, 0, 15, 12)); d.setFullYear(2025); return d.getFullYear(); })()',
	);
	add(
		'Date',
		'Date.prototype.setMonth',
		'Date.prototype.setMonth()',
		'(() => { const d = new Date(Date.UTC(2020, 0, 15, 12)); d.setMonth(6); return d.getMonth(); })()',
	);
	add(
		'Date',
		'Date.prototype.setDate',
		'Date.prototype.setDate()',
		'(() => { const d = new Date(Date.UTC(2020, 0, 15, 12)); d.setDate(20); return d.getDate(); })()',
	);
	add(
		'Date',
		'Date.prototype.setHours',
		'Date.prototype.setHours()',
		'(() => { const d = new Date(Date.UTC(2020, 0, 15, 12)); d.setHours(5); return d.getHours(); })()',
	);
	add(
		'Date',
		'Date.prototype.setTime',
		'Date.prototype.setTime()',
		'(() => { const d = new Date(0); return d.setTime(123456); })()',
	);

	// ---------------------------------------------------------------------------
	// 8. RegExp
	// ---------------------------------------------------------------------------
	add(
		'RegExp',
		'RegExp.prototype.exec',
		'RegExp.prototype.exec(<g>)',
		'(() => { const r = /a(\\d)/g; const m1 = r.exec("a1a2"); const m2 = r.exec("a1a2"); return [m1 && m1[1], m2 && m2[1], r.lastIndex]; })()',
	);
	add(
		'RegExp',
		'RegExp.prototype.test',
		'RegExp.prototype.test(<g>)',
		'(() => { const r = /a/g; return [r.test("aba"), r.lastIndex, r.test("aba"), r.lastIndex, r.test("aba"), r.lastIndex]; })()',
	);
	add('RegExp', 'RegExp.flags.i', 'RegExp(/i)', '/abc/i.test("AbC")');
	add('RegExp', 'RegExp.flags.m', 'RegExp(/m)', '/^b/m.test("a\\nb")');
	add('RegExp', 'RegExp.flags.s', 'RegExp(/s)', '/a.b/s.test("a\\nb")');
	add(
		'RegExp',
		'RegExp.flags.u',
		'RegExp(/u)',
		'/\\u{1F600}/u.test("\\uD83D\\uDE00")',
	);
	add(
		'RegExp',
		'RegExp.flags.y',
		'RegExp(/y)',
		'(() => { const r = /a/y; r.lastIndex = 1; return [r.test("ba"), r.lastIndex, r.test("ba")]; })()',
	);
	add(
		'RegExp',
		'RegExp.constructor',
		'new RegExp(<invalid>)',
		'new RegExp("[")',
	);

	// ---------------------------------------------------------------------------
	// 9. Map and Set
	// ---------------------------------------------------------------------------
	add(
		'Map/Set',
		'Map.prototype.get/set',
		'Map.get/set(<num>)',
		'(() => { const m = new Map([[1, 2]]); m.set(3, 4); return [m.get(1), m.get(3), m.size]; })()',
	);
	add(
		'Map/Set',
		'Map.prototype.has/delete',
		'Map.has/delete(<num>)',
		'(() => { const m = new Map([[1, 2]]); return [m.has(1), m.delete(1), m.has(1), m.size]; })()',
	);
	add(
		'Map/Set',
		'Map.prototype.clear',
		'Map.clear()',
		'(() => { const m = new Map([[1, 2]]); m.clear(); return m.size; })()',
	);
	add(
		'Map/Set',
		'Map.prototype.keys',
		'Map.keys() via Array.from',
		'Array.from(new Map([[1, 2], [3, 4]]).keys())',
	);
	add(
		'Map/Set',
		'Map.prototype.keys',
		'Map.keys() via for..of',
		'(() => { const out = []; for (const k of new Map([[1, 2], [3, 4]]).keys()) out.push(k); return out; })()',
	);
	add(
		'Map/Set',
		'Map.prototype.values',
		'Map.values() via Array.from',
		'Array.from(new Map([[1, 2], [3, 4]]).values())',
	);
	add(
		'Map/Set',
		'Map.prototype.values',
		'Map.values() via for..of',
		'(() => { const out = []; for (const v of new Map([[1, 2], [3, 4]]).values()) out.push(v); return out; })()',
	);
	add(
		'Map/Set',
		'Map.prototype.entries',
		'Map.entries() via Array.from',
		'Array.from(new Map([[1, 2], [3, 4]]).entries())',
	);
	add(
		'Map/Set',
		'Map.prototype.entries',
		'Map.entries() via for..of',
		'(() => { const out = []; for (const [k, v] of new Map([[1, 2], [3, 4]]).entries()) out.push(k * 10 + v); return out; })()',
	);
	add(
		'Map/Set',
		'Map.prototype.forEach',
		'Map.forEach()',
		'(() => { const out = []; new Map([[1, 2], [3, 4]]).forEach((v, k) => out.push(k * 10 + v)); return out; })()',
	);
	add(
		'Map/Set',
		'Map.iteration',
		'Map for..of',
		'(() => { const out = []; for (const [k, v] of new Map([[1, 2], [3, 4]])) out.push(k + v); return out; })()',
	);
	add(
		'Map/Set',
		'Map.SameValueZero',
		'Map NaN/-0 keys',
		'(() => { const m = new Map(); m.set(NaN, "n"); m.set(-0, "z"); return [m.get(NaN), m.get(0)]; })()',
	);
	add(
		'Map/Set',
		'Set.prototype.add/has/delete',
		'Set.add/has/delete()',
		'(() => { const s = new Set([1, 2]); s.add(2); s.add(3); return [s.size, s.has(3), s.delete(1), s.size]; })()',
	);
	add(
		'Map/Set',
		'Set.prototype.clear',
		'Set.clear()',
		'(() => { const s = new Set([1, 2]); s.clear(); return s.size; })()',
	);
	add(
		'Map/Set',
		'Set.prototype.keys',
		'Set.keys() via Array.from',
		'Array.from(new Set([1, 2]).keys())',
	);
	add(
		'Map/Set',
		'Set.prototype.keys',
		'Set.keys() via for..of',
		'(() => { const out = []; for (const k of new Set([1, 2]).keys()) out.push(k); return out; })()',
	);
	add(
		'Map/Set',
		'Set.prototype.values',
		'Set.values() via Array.from',
		'Array.from(new Set([1, 2]).values())',
	);
	add(
		'Map/Set',
		'Set.prototype.values',
		'Set.values() via for..of',
		'(() => { const out = []; for (const v of new Set([1, 2]).values()) out.push(v); return out; })()',
	);
	add(
		'Map/Set',
		'Set.prototype.entries',
		'Set.entries() via Array.from',
		'Array.from(new Set([1, 2]).entries())',
	);
	add(
		'Map/Set',
		'Set.prototype.entries',
		'Set.entries() via for..of',
		'(() => { const out = []; for (const [a, b] of new Set([1, 2]).entries()) out.push(a + b); return out; })()',
	);
	add(
		'Array.prototype',
		'Array.from',
		'Array.from(<arr>)',
		'Array.from([1, 2, 3])',
	);
	add(
		'Array.prototype',
		'Array.from',
		'Array.from(<str>)',
		'Array.from("abc")',
	);
	add(
		'Map/Set',
		'Set.prototype.forEach',
		'Set.forEach()',
		'(() => { const out = []; new Set([1, 2]).forEach((v) => out.push(v * 2)); return out; })()',
	);
	add(
		'Map/Set',
		'Set.iteration',
		'Set for..of',
		'(() => { const out = []; for (const v of new Set([1, 2, 3])) out.push(v); return out; })()',
	);
	add(
		'Map/Set',
		'Set.SameValueZero',
		'Set NaN/-0',
		'(() => { const s = new Set([NaN, -0]); return [s.has(NaN), s.has(0), s.size]; })()',
	);

	// ---------------------------------------------------------------------------
	// 10. Promise (async script mode to capture microtask resolution & order)
	// ---------------------------------------------------------------------------
	add(
		'Promise',
		'Promise.resolve/then',
		'Promise.resolve().then()',
		'Promise.resolve(42).then(v => console.log("P:" + v));',
		'script',
	);
	add(
		'Promise',
		'Promise.reject/catch',
		'Promise.reject().catch()',
		'Promise.reject("boom").catch(e => console.log("C:" + e));',
		'script',
	);
	add(
		'Promise',
		'Promise.prototype.finally',
		'Promise.finally()',
		'const log = []; Promise.resolve(7).finally(() => log.push("fin")).then(v => { log.push(v); console.log(log.join(",")); });',
		'script',
	);
	add(
		'Promise',
		'Promise.all',
		'Promise.all()',
		'Promise.all([Promise.resolve(1), 2, Promise.resolve(3)]).then(v => console.log(v.join(",")));',
		'script',
	);
	add(
		'Promise',
		'Promise.allSettled',
		'Promise.allSettled()',
		'Promise.allSettled([Promise.resolve(1), Promise.reject("x")]).then(v => console.log(v.map(r => r.status + ":" + (r.value ?? r.reason)).join(",")));',
		'script',
	);
	add(
		'Promise',
		'Promise.race',
		'Promise.race()',
		'Promise.race([Promise.resolve("first"), Promise.resolve("second")]).then(v => console.log(v));',
		'script',
	);
	add(
		'Promise',
		'Promise.any',
		'Promise.any()',
		'Promise.any([Promise.reject("e1"), Promise.resolve("ok")]).then(v => console.log(v));',
		'script',
	);
	add(
		'Promise',
		'Promise.any',
		'Promise.any(<all_reject>)',
		'Promise.any([Promise.reject("e1"), Promise.reject("e2")]).catch(e => console.log(e && e.name ? e.name : typeof e));',
		'script',
	);
	add(
		'Promise',
		'Promise.microtaskOrder',
		'Promise microtask order',
		'const out = []; out.push(1); Promise.resolve().then(() => { out.push(3); Promise.resolve().then(() => { out.push(5); console.log(out.join(",")); }); }); Promise.resolve().then(() => out.push(4)); out.push(2);',
		'script',
	);

	// ---------------------------------------------------------------------------
	// 11. Symbol
	// ---------------------------------------------------------------------------
	add('Symbol', 'Symbol()', 'typeof Symbol(<str>)', 'typeof Symbol("x")');
	add(
		'Symbol',
		'Symbol.uniqueness',
		'Symbol(<str>) === Symbol(<str>)',
		'Symbol("x") === Symbol("x")',
	);
	add(
		'Symbol',
		'Symbol.for',
		'Symbol.for(<str>)',
		'Symbol.for("k") === Symbol.for("k")',
	);
	add(
		'Symbol',
		'Symbol.keyFor',
		'Symbol.keyFor(Symbol.for(<str>))',
		'Symbol.keyFor(Symbol.for("k"))',
	);
	add(
		'Symbol',
		'Symbol.keyFor',
		'Symbol.keyFor(Symbol(<str>))',
		'Symbol.keyFor(Symbol("k"))',
	);
	add(
		'Symbol',
		'Symbol.iterator',
		'typeof Symbol.iterator',
		'typeof Symbol.iterator',
	);
	add(
		'Symbol',
		'Symbol.asyncIterator',
		'typeof Symbol.asyncIterator',
		'typeof Symbol.asyncIterator',
	);
	add(
		'Symbol',
		'Symbol.toPrimitive',
		'typeof Symbol.toPrimitive',
		'typeof Symbol.toPrimitive',
	);
	add(
		'Symbol',
		'Symbol.toStringTag',
		'typeof Symbol.toStringTag',
		'typeof Symbol.toStringTag',
	);
	add(
		'Symbol',
		'Symbol.hasInstance',
		'typeof Symbol.hasInstance',
		'typeof Symbol.hasInstance',
	);
	add('Symbol', 'Symbol.coercion', '"" + Symbol(<str>)', '"" + Symbol("x")');

	// ---------------------------------------------------------------------------
	// 12. TypedArrays
	// ---------------------------------------------------------------------------
	const typedArrays = [
		['Int8Array', 1, 'new Int8Array([127, 128, -129])'],
		['Uint8Array', 1, 'new Uint8Array([0, 255, 256, -1])'],
		['Uint8ClampedArray', 1, 'new Uint8ClampedArray([-5, 100, 300])'],
		['Int16Array', 2, 'new Int16Array([32767, 32768])'],
		['Uint16Array', 2, 'new Uint16Array([65535, 65536])'],
		['Int32Array', 4, 'new Int32Array([2147483647, -2147483648])'],
		['Uint32Array', 4, 'new Uint32Array([4294967295, -1])'],
		['Float32Array', 4, 'new Float32Array([1.5, -0.5])'],
		['Float64Array', 8, 'new Float64Array([1.5, NaN, Infinity])'],
	];
	for (const [name, , ctor] of typedArrays) {
		add(
			'TypedArray',
			`${name}.BYTES_PER_ELEMENT`,
			`${name}.BYTES_PER_ELEMENT`,
			`${name}.BYTES_PER_ELEMENT`,
		);
		add(
			'TypedArray',
			`${name}.construct`,
			`${name}(<arr>)`,
			`Array.from(${ctor})`,
		);
	}
	add(
		'TypedArray',
		'TypedArray.prototype.fill',
		'Uint8Array.fill()',
		'Array.from(new Uint8Array(4).fill(7, 1, 3))',
	);
	add(
		'TypedArray',
		'TypedArray.prototype.copyWithin',
		'Uint8Array.copyWithin()',
		'Array.from(new Uint8Array([1,2,3,4,5]).copyWithin(0, 3))',
	);
	add(
		'TypedArray',
		'TypedArray.prototype.indexOf',
		'Uint8Array.indexOf()',
		'new Uint8Array([10,20,30]).indexOf(20)',
	);
	add(
		'TypedArray',
		'TypedArray.prototype.includes',
		'Uint8Array.includes()',
		'new Uint8Array([10,20,30]).includes(20)',
	);
	add(
		'TypedArray',
		'TypedArray.prototype.at',
		'Uint8Array.at(<neg>)',
		'new Uint8Array([10,20,30]).at(-1)',
	);
	add(
		'TypedArray',
		'TypedArray.prototype.map',
		'Uint8Array.map()',
		'Array.from(new Uint8Array([1,2,3]).map(x => x * 10))',
	);
	add(
		'TypedArray',
		'TypedArray.prototype.filter',
		'Uint8Array.filter()',
		'Array.from(new Uint8Array([1,2,3,4]).filter(x => x > 2))',
	);
	add(
		'TypedArray',
		'TypedArray.prototype.forEach',
		'Uint8Array.forEach()',
		'(() => { let s = 0; new Uint8Array([1,2,3]).forEach(v => s += v); return s; })()',
	);
	add(
		'TypedArray',
		'TypedArray.prototype.reduce',
		'Uint8Array.reduce()',
		'new Uint8Array([1,2,3]).reduce((a, b) => a + b, 0)',
	);

	// ---------------------------------------------------------------------------
	// 13. Globals
	// ---------------------------------------------------------------------------
	add('Globals', 'isNaN', 'isNaN(<str>)', 'isNaN("abc")');
	add('Globals', 'isNaN', 'isNaN(<nullish>)', 'isNaN(undefined)');
	add('Globals', 'isNaN', 'isNaN(<sym>)', 'isNaN(Symbol("x"))');
	add('Globals', 'isFinite', 'isFinite(<str>)', 'isFinite("42")');
	add('Globals', 'isFinite', 'isFinite(<inf>)', 'isFinite(Infinity)');
	add('Globals', 'parseInt', 'parseInt(<str>, <radix>)', 'parseInt("0x10")');
	add('Globals', 'parseInt', 'parseInt(<str>, <radix10>)', 'parseInt("08")');
	add('Globals', 'parseInt', 'parseInt(<bad_radix>)', 'parseInt("10", 37)');
	add('Globals', 'parseFloat', 'parseFloat(<str>)', 'parseFloat("1e3abc")');
	add('Globals', 'parseFloat', 'parseFloat(<str_ws>)', 'parseFloat(" 42 ")');
	add(
		'Globals',
		'encodeURIComponent',
		'encodeURIComponent(<str>)',
		'encodeURIComponent("a b?c=1&d=2")',
	);
	add(
		'Globals',
		'encodeURIComponent',
		'encodeURIComponent(<lone_surrogate>)',
		'encodeURIComponent("\\uD800")',
	);
	add(
		'Globals',
		'decodeURIComponent',
		'decodeURIComponent(<str>)',
		'decodeURIComponent("a%20b%3Fc%3D1")',
	);
	add(
		'Globals',
		'decodeURIComponent',
		'decodeURIComponent(<bad>)',
		'decodeURIComponent("%E0%A4%A")',
	);
	add(
		'Globals',
		'encodeURI',
		'encodeURI(<str>)',
		'encodeURI("https://example.com/a b?c=1")',
	);
	add(
		'Globals',
		'decodeURI',
		'decodeURI(<str>)',
		'decodeURI("https://example.com/a%20b?c=1")',
	);
	add('Globals', 'decodeURI', 'decodeURI(<bad>)', 'decodeURI("%ZZ")');
	add('Globals', 'escape', 'escape(<str>)', 'escape("abc 123@*_+-./")');
	add('Globals', 'unescape', 'unescape(<str>)', 'unescape("abc%20123")');
	add(
		'Globals',
		'globalThis',
		'globalThis === globalThis.globalThis',
		'globalThis === globalThis.globalThis',
	);
	add(
		'Globals',
		'structuredClone',
		'structuredClone(<obj>)',
		'(() => { const a = { x: [1, 2] }; const b = structuredClone(a); b.x.push(3); return [a.x.length, b.x.length]; })()',
	);
	add(
		'Globals',
		'structuredClone',
		'structuredClone(<fn>)',
		'structuredClone(() => {})',
	);
	add(
		'Globals',
		'queueMicrotask',
		'queueMicrotask()',
		'const out = []; out.push("a"); queueMicrotask(() => { out.push("c"); console.log(out.join(",")); }); out.push("b");',
		'script',
	);
	add(
		'Globals',
		'TextEncoder',
		'new TextEncoder().encode(<str>)',
		'Array.from(new TextEncoder().encode("hi"))',
	);
	add(
		'Globals',
		'TextDecoder',
		'new TextDecoder().decode(<ta>)',
		'new TextDecoder().decode(new Uint8Array([104, 105]))',
	);
	add(
		'Globals',
		'URL',
		'new URL(<str>)',
		'(() => { const u = new URL("https://example.com:8080/p?a=1#h"); return [u.protocol, u.hostname, u.port, u.pathname, u.search, u.hash]; })()',
	);
	add('Globals', 'URL', 'new URL(<bad>)', 'new URL("not a url")');
	add(
		'Globals',
		'URLSearchParams',
		'new URLSearchParams(<str>)',
		'(() => { const p = new URLSearchParams("a=1&b=2&a=3"); return [p.get("a"), p.getAll("a").join(","), p.has("b"), p.toString()]; })()',
	);
	add(
		'Globals',
		'AbortController',
		'new AbortController()',
		'(() => { const c = new AbortController(); const b0 = c.signal.aborted; c.abort(); return [b0, c.signal.aborted]; })()',
	);

	// ---------------------------------------------------------------------------
	// 14. Async functions and await
	// ---------------------------------------------------------------------------
	add(
		'Async',
		'async function',
		'async function return',
		'async function f() { return 42; } f().then(v => console.log("A:" + v));',
		'script',
	);
	add(
		'Async',
		'async arrow',
		'async () => val',
		'const f = async () => 42; f().then(v => console.log("A:" + v));',
		'script',
	);
	add(
		'Async',
		'await Promise',
		'await Promise.resolve()',
		'async function f() { return await Promise.resolve(99); } f().then(v => console.log("A:" + v));',
		'script',
	);
	add(
		'Async',
		'await chain',
		'multiple awaits',
		'async function f() { const a = await 1; const b = await Promise.resolve(2); return a + b; } f().then(v => console.log("A:" + v));',
		'script',
	);
	add(
		'Async',
		'async throw',
		'async throw -> reject',
		'async function f() { throw new TypeError("boom"); } f().catch(e => console.log(e && e.name ? e.name : typeof e));',
		'script',
	);
	add(
		'Async',
		'await try/catch',
		'await rejected in try/catch',
		'async function f() { try { await Promise.reject("err"); return "no"; } catch (e) { return "caught:" + e; } } f().then(v => console.log(v));',
		'script',
	);
	add(
		'Async',
		'async method',
		'class async method',
		'class C { async m(x) { return await Promise.resolve(x * 2); } } new C().m(21).then(v => console.log("A:" + v));',
		'script',
	);
	add(
		'Async',
		'await microtask order',
		'async suspension order',
		'const out = []; async function f() { out.push(1); await Promise.resolve(); out.push(3); } f().then(() => console.log(out.join(","))); out.push(2);',
		'script',
	);
	add(
		'Async',
		'async return Promise',
		'typeof (async()=>{})().then',
		'typeof (async () => 1)().then',
	);
	add(
		'Async',
		'async instanceof Promise',
		'(async()=>{})() instanceof Promise',
		'(async () => 1)() instanceof Promise',
	);
	add(
		'Async',
		'async try/finally',
		'async return with finally',
		'const log = []; async function f() { try { return await Promise.resolve(7); } finally { log.push("fin"); } } f().then(v => { log.push(v); console.log(log.join(",")); });',
		'script',
	);

	// ---------------------------------------------------------------------------
	// 15. Generators (function*, yield, yield*)
	// ---------------------------------------------------------------------------
	add(
		'Generator',
		'function* yield',
		'Array.from(gen())',
		'(() => { function* g() { yield 1; yield 2; yield 3; } return Array.from(g()); })()',
	);
	add(
		'Generator',
		'Generator.prototype.next',
		'gen().next() sequence',
		'(() => { function* g() { yield 10; yield 20; } const it = g(); return [it.next().value, it.next().value, it.next().done]; })()',
	);
	add(
		'Generator',
		'function* return',
		'gen() return value',
		'(() => { function* g() { yield 1; return 99; } const it = g(); const a = it.next(); const b = it.next(); return [a.value, a.done, b.value, b.done]; })()',
	);
	add(
		'Generator',
		'yield*',
		'yield* delegation',
		'(() => { function* inner() { yield 2; yield 3; } function* outer() { yield 1; yield* inner(); yield 4; } return Array.from(outer()); })()',
	);
	add(
		'Generator',
		'Generator.next(arg)',
		'next(val) resume value',
		'(() => { function* g() { const x = yield 1; yield x * 10; } const it = g(); const a = it.next(); const b = it.next(5); return [a.value, b.value]; })()',
	);
	add(
		'Generator',
		'Generator for..of',
		'for..of over generator',
		'(() => { function* g() { yield 1; yield 2; yield 3; } const out = []; for (const v of g()) out.push(v); return out; })()',
	);
	add(
		'Generator',
		'class generator method',
		'class { *m() {} }',
		'(() => { class C { *m() { yield "a"; yield "b"; } } return Array.from(new C().m()); })()',
	);
	add(
		'Generator',
		'Generator.prototype.return',
		'gen().return(val)',
		'(() => { const g = function*() { yield 1; yield 2; }; const it = g(); it.next(); const r = it.return(7); return [r.value, r.done]; })()',
	);
	add(
		'Generator',
		'Generator.prototype.throw',
		'gen().throw(err)',
		'(() => { function* g() { try { yield 1; } catch (e) { yield "caught:" + e; } } const it = g(); it.next(); return it.throw("boom").value; })()',
	);
	add(
		'Generator',
		'Generator typeof next',
		'typeof (function*(){})().next',
		'typeof (function*(){})().next',
	);

	// ---------------------------------------------------------------------------
	// 16. New compiler.rs batch surfaces (DataView, Language, Function, Object.hasOwn, multi-arg)
	// ---------------------------------------------------------------------------
	add(
		'TypedArray',
		'DataView.Float32',
		'DataView setFloat32/getFloat32',
		'(() => { const b = new ArrayBuffer(8); const dv = new DataView(b); dv.setFloat32(0, 1.5, true); return dv.getFloat32(0, true); })()',
	);
	add(
		'TypedArray',
		'DataView.Int32',
		'DataView setInt32/getInt32',
		'(() => { const b = new ArrayBuffer(8); const dv = new DataView(b); dv.setInt32(0, -123456, false); return dv.getInt32(0, false); })()',
	);
	add(
		'TypedArray',
		'Float32Array.IEEE754',
		'Float32Array exact f32',
		'new Float32Array([1.337])[0]',
	);
	add(
		'Language',
		'StringToNumber',
		'Number("42") / +"42" / "10"-"2"',
		'[Number("42"), +"42", "10" - "2"]',
	);
	add(
		'Language',
		'Boolean()',
		'Boolean(x) coercion',
		'[Boolean(0), Boolean(""), Boolean("0"), Boolean([])]',
	);
	add(
		'Language',
		'try/finally return',
		'try/finally on return',
		'(() => { let x = 0; function f() { try { return 1; } finally { x = 2; } } const r = f(); return [r, x]; })()',
	);
	add(
		'Language',
		'try/finally break',
		'try/finally on break',
		'(() => { let x = 0; for (let i = 0; i < 3; i++) { try { if (i === 1) break; } finally { x++; } } return x; })()',
	);
	add(
		'Language',
		'try/finally continue',
		'try/finally on continue',
		'(() => { let x = 0; for (let i = 0; i < 3; i++) { try { if (i === 1) continue; } finally { x++; } } return x; })()',
	);
	add(
		'Language',
		'loose equality ==',
		'== and != coercions',
		'[null == undefined, 0 == false, "" == 0, "42" == 42, null == 0, NaN == NaN, 1 != "1"]',
	);
	add(
		'Language',
		'optional chaining',
		'nested ?. and ?.()',
		'(() => { const o = { a: { b: 7 }, n: null }; return [o?.a?.b, o?.n?.b?.c, o?.n?.()]; })()',
	);
	add(
		'Language',
		'delete operator',
		'delete obj.prop',
		'(() => { const o = { a: 1, b: 2 }; return [delete o.a, "a" in o, o.b]; })()',
	);
	add(
		'Language',
		'throw ErrorSub',
		'throw new RangeError',
		'(() => { try { throw new RangeError("r"); } catch (e) { return [e.name, e instanceof RangeError]; } })()',
	);
	add(
		'Language',
		'super.method',
		'class super.method()',
		'(() => { class A { m() { return 10; } } class B extends A { m() { return super.m() + 5; } } return new B().m(); })()',
	);
	add(
		'Object',
		'Object.hasOwn',
		'Object.hasOwn(<obj>, <str>)',
		'[Object.hasOwn({a:1}, "a"), Object.hasOwn({a:1}, "toString")]',
	);
	add(
		'Object',
		'Object.prototype.hasOwnProperty',
		'obj.hasOwnProperty(<str>)',
		'[({a:1}).hasOwnProperty("a"), ({a:1}).hasOwnProperty("toString")]',
	);
	add(
		'Object',
		'Object.prototype.toString',
		'Object.prototype.toString.call(<arr>)',
		'Object.prototype.toString.call([1,2])',
	);
	add(
		'Object',
		'Object.prototype.propertyIsEnumerable',
		'obj.propertyIsEnumerable(<str>)',
		'({a:1}).propertyIsEnumerable("a")',
	);
	add(
		'Function',
		'Function.prototype.call',
		'fn.call(thisArg, ...args)',
		'((a, b) => this.x + a + b).call ? (function(a, b) { return this.x + a + b; }).call({x: 10}, 2, 3) : undefined',
	);
	add(
		'Function',
		'Function.prototype.apply',
		'fn.apply(thisArg, args)',
		'(function(a, b, c) { return this.x + a + b + c; }).apply({x: 10}, [1, 2, 3])',
	);
	add(
		'Object',
		'Object.assign',
		'Object.assign(<4 args>)',
		'Object.assign({}, {a:1}, {b:2}, {c:3})',
	);
	add(
		'JSON',
		'JSON.stringify',
		'JSON.stringify(<3 args>)',
		'JSON.stringify({a:1, b:2}, ["b"], 2)',
	);
	add(
		'String',
		'String.fromCodePoint',
		'String.fromCodePoint(<4 args>)',
		'String.fromCodePoint(65, 66, 67, 68)',
	);

	// ---------------------------------------------------------------------------
	// Phase 2: Seeded grammar fuzzing across the full 41-value argument pool
	// ---------------------------------------------------------------------------
	const fuzzTemplates = [
		// Math with random pool args (1, 2, 3 args)
		() => {
			const fn = pick(rng, mathFns);
			const a = pick(rng, ARG_POOL);
			return [
				'Math',
				`Math.${fn}`,
				`Math.${fn}(<${a.kind}>)`,
				`Math.${fn}(${a.expr})`,
			];
		},
		() => {
			const fn = pick(rng, ['max', 'min', 'pow', 'atan2', 'imul', 'hypot']);
			const a = pick(rng, ARG_POOL);
			const b = pick(rng, ARG_POOL);
			return [
				'Math',
				`Math.${fn}`,
				`Math.${fn}(<${a.kind}>, <${b.kind}>)`,
				`Math.${fn}(${a.expr}, ${b.expr})`,
			];
		},
		() => {
			const fn = pick(rng, ['max', 'min', 'hypot']);
			const a = pick(rng, ARG_POOL);
			const b = pick(rng, ARG_POOL);
			const c = pick(rng, ARG_POOL);
			return [
				'Math',
				`Math.${fn}`,
				`Math.${fn}(<${a.kind}>, <${b.kind}>, <${c.kind}>)`,
				`Math.${fn}(${a.expr}, ${b.expr}, ${c.expr})`,
			];
		},
		// Object static methods with pool args
		() => {
			const fn = pick(rng, [
				'keys',
				'values',
				'entries',
				'isFrozen',
				'isSealed',
				'getOwnPropertyNames',
				'getPrototypeOf',
			]);
			const a = pick(rng, ARG_POOL);
			return [
				'Object',
				`Object.${fn}`,
				`Object.${fn}(<${a.kind}>)`,
				`Object.${fn}(${a.expr})`,
			];
		},
		() => {
			const a = pick(rng, ARG_POOL);
			const b = pick(rng, ARG_POOL);
			return [
				'Object',
				'Object.is',
				`Object.is(<${a.kind}>, <${b.kind}>)`,
				`Object.is(${a.expr}, ${b.expr})`,
			];
		},
		// Number static methods with pool args
		() => {
			const fn = pick(rng, [
				'isFinite',
				'isNaN',
				'isSafeInteger',
				'parseFloat',
				'parseInt',
			]);
			const a = pick(rng, ARG_POOL);
			return [
				'Number',
				`Number.${fn}`,
				`Number.${fn}(<${a.kind}>)`,
				`Number.${fn}(${a.expr})`,
			];
		},
		// Number.prototype methods with numeric pool args
		() => {
			const numPool = ARG_POOL.slice(0, 17);
			const recv = pick(rng, numPool);
			const fn = pick(rng, [
				'toFixed',
				'toPrecision',
				'toExponential',
				'toString',
			]);
			const arg = pick(rng, [
				'0',
				'2',
				'16',
				'undefined',
				'(-1)',
				'101',
				'NaN',
			]);
			return [
				'Number',
				`Number.prototype.${fn}`,
				`Number.prototype.${fn}(<${recv.kind}>, <arg>)`,
				`(${recv.expr}).${fn}(${arg})`,
			];
		},
		// String.prototype methods with pool args
		() => {
			const strRecv = pick(rng, [
				'""',
				'"0"',
				'"abc"',
				'"1e3"',
				'" 42 "',
				'"ababa"',
			]);
			const fn = pick(rng, [
				'at',
				'charAt',
				'charCodeAt',
				'codePointAt',
				'slice',
				'substring',
				'substr',
				'repeat',
				'padStart',
				'padEnd',
				'indexOf',
				'lastIndexOf',
				'includes',
				'startsWith',
				'endsWith',
				'split',
			]);
			const a = pick(rng, ARG_POOL);
			return [
				'String.prototype',
				`String.prototype.${fn}`,
				`String.prototype.${fn}(<${a.kind}>)`,
				`${strRecv}.${fn}(${a.expr})`,
			];
		},
		// Array.prototype methods with pool args
		() => {
			const arrRecv = pick(rng, ['[]', '[1,2,3]', '[3,1,2]', '[,1,,2]']);
			const fn = pick(rng, [
				'includes',
				'indexOf',
				'lastIndexOf',
				'at',
				'join',
				'slice',
				'concat',
				'flat',
			]);
			const a = pick(rng, ARG_POOL);
			return [
				'Array.prototype',
				`Array.prototype.${fn}`,
				`Array.prototype.${fn}(<${a.kind}>)`,
				`${arrRecv}.${fn}(${a.expr})`,
			];
		},
		// JSON.stringify / JSON.parse with pool args
		() => {
			const a = pick(rng, ARG_POOL);
			return [
				'JSON',
				'JSON.stringify',
				`JSON.stringify(<${a.kind}>)`,
				`JSON.stringify(${a.expr})`,
			];
		},
		() => {
			const a = pick(rng, ARG_POOL);
			return [
				'JSON',
				'JSON.parse',
				`JSON.parse(<${a.kind}>)`,
				`JSON.parse(${a.expr})`,
			];
		},
		// Globals with pool args
		() => {
			const fn = pick(rng, [
				'isNaN',
				'isFinite',
				'parseInt',
				'parseFloat',
				'encodeURIComponent',
				'decodeURIComponent',
				'encodeURI',
				'decodeURI',
				'escape',
				'unescape',
			]);
			const a = pick(rng, ARG_POOL);
			return ['Globals', fn, `${fn}(<${a.kind}>)`, `${fn}(${a.expr})`];
		},
		// Date.parse / new Date with pool args
		() => {
			const a = pick(rng, ARG_POOL);
			return [
				'Date',
				'Date.parse',
				`Date.parse(<${a.kind}>)`,
				`Date.parse(${a.expr})`,
			];
		},
		// TypedArray methods with pool args
		() => {
			const fn = pick(rng, ['at', 'indexOf', 'includes', 'fill']);
			const a = pick(rng, ARG_POOL.slice(0, 28));
			return [
				'TypedArray',
				`TypedArray.prototype.${fn}`,
				`Uint8Array.${fn}(<${a.kind}>)`,
				`Array.from(new Uint8Array([1,2,3]).${fn}(${a.expr}) ?? [])`,
			];
		},
	];

	const cap = Math.min(Math.max(1, max), 4000);
	let attempts = 0;
	while (cases.length < cap && attempts < cap * 20) {
		attempts++;
		const gen = pick(rng, fuzzTemplates);
		const [cat, surf, shape, expr] = gen();
		add(cat, surf, shape, expr, 'eval');
	}

	return cases.slice(0, cap);
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
	const args = process.argv.slice(2);
	let max = 750;
	let seed = 42;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--max' && args[i + 1]) max = Number(args[++i]);
		if (args[i] === '--seed' && args[i + 1]) seed = Number(args[++i]);
	}
	const cases = generateCases({ max, seed });
	process.stdout.write(JSON.stringify(cases, null, 2) + '\n');
}

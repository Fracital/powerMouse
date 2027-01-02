// Parses and serializes HTML srcset / imagesrcset image candidates per
// WHATWG HTML §4.8.4.3.7 (supporting URLs with embedded commas such as CDN
// transform paths and data: URIs, multi-line attributes, and parenthesized
// descriptors). Kept compact because this module is bundled into every
// proxied document frame.
//
// stringifySrcset adapted from srcset 5.0.3, MIT License, Copyright (c)
// Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com).

export interface SrcSetDefinition {
	url: string;
	width?: number;
	height?: number;
	density?: number;
}

const isAsciiSpace = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

export function parseSrcset(srcset: string): SrcSetDefinition[] {
	const results: SrcSetDefinition[] = [];
	const len = srcset.length;
	let i = 0;

	while (i < len) {
		while (i < len) {
			const c = srcset.charCodeAt(i);
			if (!isAsciiSpace(c) && c !== 44) break;
			i++;
		}
		if (i >= len) break;

		const urlStart = i;
		while (i < len && !isAsciiSpace(srcset.charCodeAt(i))) i++;
		let urlEnd = i;

		if (srcset.charCodeAt(urlEnd - 1) === 44) {
			while (urlEnd > urlStart && srcset.charCodeAt(urlEnd - 1) === 44)
				urlEnd--;
			if (urlEnd > urlStart)
				results.push({ url: srcset.slice(urlStart, urlEnd) });
			continue;
		}

		const descStart = i;
		let depth = 0;
		while (i < len) {
			const c = srcset.charCodeAt(i);
			if (c === 40) depth++;
			else if (c === 41) {
				if (depth > 0) depth--;
			} else if (c === 44 && depth === 0) break;
			i++;
		}
		const descEnd = i;
		if (i < len) i++;

		const result: SrcSetDefinition = { url: srcset.slice(urlStart, urlEnd) };
		let p = descStart;
		while (p < descEnd) {
			while (p < descEnd && isAsciiSpace(srcset.charCodeAt(p))) p++;
			if (p >= descEnd) break;
			const tokStart = p;
			while (p < descEnd && !isAsciiSpace(srcset.charCodeAt(p))) p++;
			if (p <= tokStart + 1) continue;
			const postfix = srcset.charCodeAt(p - 1);
			if (postfix !== 119 && postfix !== 104 && postfix !== 120) continue;
			const descEndPos = p - 1;
			let value: number;
			if (descEndPos - tokStart <= 15) {
				let acc = 0;
				let isInt = true;
				for (let di = tokStart; di < descEndPos; di++) {
					const dc = srcset.charCodeAt(di);
					if (dc < 48 || dc > 57) {
						isInt = false;
						break;
					}
					acc = acc * 10 + (dc - 48);
				}
				value = isInt ? acc : Number.parseFloat(srcset.slice(tokStart, descEndPos));
			} else {
				value = Number.parseFloat(srcset.slice(tokStart, descEndPos));
			}
			if (Number.isNaN(value)) continue;
			if (postfix === 119) result.width = value;
			else if (postfix === 104) result.height = value;
			else result.density = value;
		}
		results.push(result);
	}

	return results;
}

export function stringifySrcset(
	definitions: readonly SrcSetDefinition[],
): string {
	let out = '';
	for (let i = 0; i < definitions.length; i++) {
		const definition = definitions[i];
		if (!definition.url) continue;
		if (out) out += ', ';
		out += definition.url;
		if (definition.width !== undefined) out += ` ${definition.width}w`;
		if (definition.height !== undefined) out += ` ${definition.height}h`;
		if (definition.density !== undefined) out += ` ${definition.density}x`;
	}
	return out;
}

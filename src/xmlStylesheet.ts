// The pseudo-attributes of an xml-stylesheet processing instruction, read
// the way Blink reads them (ProcessingInstruction::CheckStyleSheet): XML
// attribute syntax, entities decoded, anything malformed reads as no
// stylesheet at all. Shared by the inject (a PI a page inserts, an XML
// document's prolog) and the worker (whether an XML document is styled by
// an XSLT).

/** the `type` values Blink applies as an XSLT; an absent or text/css type is CSS */
function isXslType(type: string): boolean {
	switch (type) {
		case 'text/xml':
		case 'text/xsl':
		case 'application/xml':
		case 'application/xhtml+xml':
		case 'application/rss+xml':
		case 'application/atom+xml':
			return true;
		default:
			return false;
	}
}

const ENTITIES = {
	__proto__: null,
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
} as unknown as Record<string, string>;

const ENTITY_RE = /&(#x[\da-f]+|#\d+|\w+);/gi;
const ATTR_RE = /([^\s=<>"'/]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const isXmlSpace = (code: number): boolean =>
	code === 32 || code === 9 || code === 10 || code === 13;
function escapeAttr(value: string): string {
	const len = value.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		let rep: string | null = null;
		if (c === 38) rep = '&amp;';
		else if (c === 60) rep = '&lt;';
		else if (c === 34) rep = '&quot;';
		else if (c === 39) rep = '&apos;';
		if (rep !== null) {
			out += value.slice(last, i) + rep;
			last = i + 1;
		}
	}
	return last === 0 ? value : out + value.slice(last);
}

function decodeEntity(whole: string, name: string): string {
	if (name.charCodeAt(0) !== 35) return ENTITIES[name] ?? whole;
	const c1 = name.charCodeAt(1);
	let code = 0;
	let i = 1;
	if (c1 === 120 || c1 === 88) {
		i = 2;
		if (i >= name.length) return whole;
		for (; i < name.length; i++) {
			const c = name.charCodeAt(i);
			let d: number;
			if (c >= 48 && c <= 57) d = c - 48;
			else if ((c | 32) >= 97 && (c | 32) <= 102) d = (c | 32) - 87;
			else break;
			code = code * 16 + d;
			if (code > 0x10ffff) return whole;
		}
	} else {
		if (i >= name.length) return whole;
		for (; i < name.length; i++) {
			const c = name.charCodeAt(i);
			if (c < 48 || c > 57) break;
			code = code * 10 + (c - 48);
			if (code > 0x10ffff) return whole;
		}
	}
	return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
}

function decode(value: string): string {
	if (!value.includes('&') || !value.includes(';')) return value;
	return value.replace(ENTITY_RE, decodeEntity);
}

export interface PseudoAttribute {
	value: string;
	/** where the quoted value starts and ends in the data (the quotes excluded) */
	start: number;
	end: number;
}

/** the data's pseudo-attributes, or null when they do not parse as XML attributes */
export function pseudoAttributes(
	data: string,
): Map<string, PseudoAttribute> | null {
	const attributes = new Map<string, PseudoAttribute>();
	let at = 0;
	while (at < data.length) {
		const start = at;
		while (at < data.length && isXmlSpace(data.charCodeAt(at))) at++;
		if (at >= data.length) break;
		// attributes are separated by whitespace
		if (start > 0 && at === start) return null;
		ATTR_RE.lastIndex = at;
		const match = ATTR_RE.exec(data);
		if (!match) return null;
		const raw = match[2] ?? match[3];
		const end = ATTR_RE.lastIndex - 1;
		if (attributes.has(match[1])) return null;
		attributes.set(match[1], {
			value: decode(raw),
			start: end - raw.length,
			end,
		});
		at = ATTR_RE.lastIndex;
	}
	return attributes;
}

/** what an xml-stylesheet PI with this data loads: a CSS sheet, an XSLT, or nothing */
export function stylesheetKind(data: string): 'css' | 'xsl' | null {
	const attributes = pseudoAttributes(data);
	if (!attributes) return null;
	const type = attributes.get('type')?.value ?? '';
	const kind =
		type === '' || type === 'text/css'
			? 'css'
			: isXslType(type)
				? 'xsl'
				: null;
	if (!kind) return null;
	// an alternate sheet with no title is no sheet
	if (
		attributes.get('alternate')?.value === 'yes' &&
		!attributes.get('title')?.value
	)
		return null;
	return attributes.has('href') ? kind : null;
}

/** the data with its href replaced by `map`'s answer (escaped for its quotes), or null when it has none */
export function mapStylesheetHref(
	data: string,
	map: (href: string) => string | null,
): string | null {
	const href = pseudoAttributes(data)?.get('href');
	if (!href) return null;
	const mapped = map(href.value);
	if (mapped === null) return null;
	const escaped = escapeAttr(mapped);
	return data.slice(0, href.start) + escaped + data.slice(href.end);
}

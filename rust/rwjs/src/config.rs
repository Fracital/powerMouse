//! What a rewrite depends on besides the script, handed over once per change
//! (`c` in the ABI) as lines of `key<TAB>value`: every value is an
//! identifier, a URL or a flag, so no JSON parser rides in the artifact. The
//! host (src/wasm/rewriter.ts) writes it from the config it has; the keys
//! are the helper names of src/helperNames.ts under the same names, plus
//! what modifyJS takes as arguments.

/// The helper names a rewritten script calls (src/helperNames.ts): a
/// deployment chooses its own, and the client's is minted per controller,
/// so none is compiled in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Names {
	/// the access API on every global (`$s$j`)
	pub access: String,
	/// the client on the window (`$P$s`, or a minted name)
	pub client: String,
	/// the stand-in marker on `location` and `eval` (`$s$L`)
	pub global_proxy: String,
	/// the stand-in's name marker (`$s$N`)
	pub global_name: String,
}

/// Feature flags controlling which rewrite passes run in `rwjs`. All flags
/// default to STomp's standard web-proxy behavior so existing callers see no
/// change; standalone consumers (such as `@sysce/stomp/rewriter`) can toggle
/// individual passes or enable CommonJS / bare-specifier routing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Passes {
	/// static `import`/`export ... from` and dynamic `import()`
	pub imports: bool,
	/// also route bare ESM specifiers (`import "pkg"`) through the host callback
	pub bare_imports: bool,
	/// bare reads/writes/refs and static member accesses of `config.routed` names
	pub globals: bool,
	/// direct `eval(...)` interception
	pub eval: bool,
	/// `postMessage` calls/reads and `with` scoping
	pub post_message: bool,
	/// computed/index member access, `super`, `in`, spreads, destructuring
	pub member_access: bool,
	/// `/*key.start.len*/` function source marks
	pub function_marks: bool,
	/// strip `debugger;` statements
	pub strip_debugger: bool,
	/// rewrite unshadowed CommonJS `require` references to `<api>.require`
	pub cjs: bool,
	/// rewrite `import.meta` to `<api>.meta(url)`
	pub import_meta: bool,
	/// guard routed global reads and `typeof` with `typeof x < "u" ? x : void 0`
	/// so undeclared host globals (e.g. `process`, `Buffer`, `window` in a Web Worker)
	/// never throw ReferenceError
	pub safe_globals: bool,
}

impl Default for Passes {
	fn default() -> Self {
		Self {
			imports: true,
			bare_imports: false,
			globals: true,
			eval: true,
			post_message: true,
			member_access: true,
			function_marks: true,
			strip_debugger: true,
			cjs: false,
			import_meta: false,
			safe_globals: false,
		}
	}
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
	pub names: Names,
	/// the access API as a rewritten script reaches it: `0..<access>`, a
	/// property of a number literal, read off Number.prototype where the
	/// inject defines it and nothing redefines it. A name (`<access>` as a
	/// global) is whatever the page's scopes make of it: a parameter, a
	/// `with` object or an eval'd `var` of that name would be handed every
	/// value a rewritten read was meant to route. Where no inject defines it
	/// (a worklet's module, src/workletLead.ts) the host names a call of the
	/// module's own function instead (`api`): a module's scope has no `with`
	/// and no sloppy eval, and the name is one no page knows
	pub api: String,
	/// the script's real URL, for `import()` of a classic script and routing
	pub url: String,
	/// the names a read of must go through the access API: the unforgeables
	/// (`eval`, `location`, `top`) and the client's name
	pub routed: Vec<String>,
	/// the temporaries the rewriter declares (`t$t`, `t$p`, `t$v` by
	/// default; a host that renames the rest renames these)
	pub temps: [String; 3],
	/// which rewrite passes are active
	pub passes: Passes,
}

impl Default for Config {
	fn default() -> Self {
		Self {
			names: Names {
				access: "$s$j".into(),
				client: "$P$s".into(),
				global_proxy: "$s$L".into(),
				global_name: "$s$N".into(),
			},
			api: "0..$s$j".into(),
			url: String::new(),
			routed: vec!["eval".into(), "location".into(), "top".into(), "$P$s".into()],
			temps: ["t$t".into(), "t$p".into(), "t$v".into()],
			passes: Passes::default(),
		}
	}
}

fn parse_flag(value: &str) -> Result<bool, String> {
	match value {
		"1" | "true" => Ok(true),
		"0" | "false" => Ok(false),
		_ => Err(format!("invalid boolean flag: {value:?}")),
	}
}

impl Config {
	/// the config the lines describe, over the defaults; an unknown key is
	/// ignored (a newer host may send more), a malformed line is an error
	pub fn parse(text: &str) -> Result<Self, String> {
		let mut config = Self::default();
		let mut client_named = false;
		let mut routed_named = false;
		let mut api = None;
		for line in text.lines() {
			if line.is_empty() {
				continue;
			}
			let Some((key, value)) = line.split_once('\t') else {
				return Err(format!("config line without a tab: {line:?}"));
			};
			match key {
				"access" => {
					config.names.access = value.to_owned();
					let mut api_s = String::with_capacity(3 + value.len());
					api_s.push_str("0..");
					api_s.push_str(value);
					config.api = api_s;
				}
				"client" => {
					config.names.client = value.to_owned();
					client_named = true;
				}
				"api" => api = Some(value.to_owned()),
				"globalProxy" => config.names.global_proxy = value.to_owned(),
				"globalName" => config.names.global_name = value.to_owned(),
				"url" => config.url = value.to_owned(),
				"tempTarget" => config.temps[0] = value.to_owned(),
				"tempProp" => config.temps[1] = value.to_owned(),
				"tempValue" => config.temps[2] = value.to_owned(),
				"routed" => {
					routed_named = true;
					config.routed = if value.is_empty() {
						Vec::new()
					} else {
						value
							.split(',')
							.filter(|item| !item.is_empty())
							.map(str::to_owned)
							.collect()
					};
				}
				"pass.imports" => config.passes.imports = parse_flag(value)?,
				"pass.bareImports" => config.passes.bare_imports = parse_flag(value)?,
				"pass.globals" => config.passes.globals = parse_flag(value)?,
				"pass.eval" => config.passes.eval = parse_flag(value)?,
				"pass.postMessage" => config.passes.post_message = parse_flag(value)?,
				"pass.memberAccess" => config.passes.member_access = parse_flag(value)?,
				"pass.functionMarks" => config.passes.function_marks = parse_flag(value)?,
				"pass.stripDebugger" => config.passes.strip_debugger = parse_flag(value)?,
				"pass.cjs" => config.passes.cjs = parse_flag(value)?,
				"pass.importMeta" => config.passes.import_meta = parse_flag(value)?,
				"pass.safeGlobals" => config.passes.safe_globals = parse_flag(value)?,
				_ => {}
			}
		}
		if let Some(api) = api {
			config.api = api;
		}
		if client_named && !routed_named {
			config.routed = vec![
				"eval".into(),
				"location".into(),
				"top".into(),
				config.names.client.clone(),
			];
		}
		Ok(config)
	}

	/// whether a name is routed through the access API
	pub fn routes(&self, name: &str) -> bool {
		self.routed.iter().any(|routed| routed == name)
	}

	/// the keys `in` must ask the access API about when literal: the helpers
	/// live on the window, where natively nothing has their names
	pub fn is_helper_key(&self, key: &str) -> bool {
		key == self.names.access
			|| key == self.names.client
			|| key == self.names.global_proxy
			|| key == self.names.global_name
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn defaults_match_the_typescript() {
		let config = Config::default();
		assert_eq!(config.names.access, "$s$j");
		assert!(config.routes("location") && config.routes("$P$s"));
		assert!(!config.routes("parent"));
	}

	#[test]
	fn lines_set_names_and_the_routed_client() {
		let config = Config::parse(
			"access\tqz\nclient\t$Abc123\nurl\thttps://a.example/x.js\nignored\t1\n",
		)
		.unwrap();
		assert_eq!(config.names.access, "qz");
		assert_eq!(config.api, "0..qz");
		assert_eq!(config.names.client, "$Abc123");
		assert!(config.routes("$Abc123") && !config.routes("$P$s"));
		assert_eq!(config.url, "https://a.example/x.js");
		assert!(config.is_helper_key("qz") && !config.is_helper_key("$P$s"));
	}

	#[test]
	fn an_api_line_names_the_expression_whatever_the_order() {
		let config = Config::parse("api\tqz()\naccess\tqz\n").unwrap();
		assert_eq!(config.names.access, "qz");
		assert_eq!(config.api, "qz()");
	}

	#[test]
	fn a_line_without_a_tab_is_refused() {
		assert!(Config::parse("access qz").is_err());
	}

	#[test]
	fn pass_flags_and_custom_routed_list() {
		let config = Config::parse(
			"api\tvibe\nrouted\twindow,process\npass.imports\t1\npass.bareImports\t1\npass.globals\t1\npass.eval\t0\npass.postMessage\t0\npass.memberAccess\t0\npass.functionMarks\t0\npass.stripDebugger\t0\npass.cjs\t1\n",
		)
		.unwrap();
		assert_eq!(config.api, "vibe");
		assert!(config.routes("window") && config.routes("process"));
		assert!(!config.routes("location") && !config.routes("eval"));
		assert!(config.passes.imports && config.passes.bare_imports && config.passes.cjs);
		assert!(!config.passes.eval && !config.passes.post_message && !config.passes.member_access);
		assert!(!config.passes.function_marks && !config.passes.strip_debugger);
	}
}

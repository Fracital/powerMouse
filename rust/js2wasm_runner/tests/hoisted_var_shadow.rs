use js2wasm_runner::run_js;

#[test]
fn airbnb_hoisted_var_shadowed_by_inner_block_const() {
	let script = r#"
		function factory(e) {
			e.createInitializerInjector = function(t = {}) {
				const o = "initializer",
					_ = [c.installJotaiDefaultStore, ...(t.installers || [])];
				{
					const c = n.default("injector-instances") || {};
					return { id: o, hydration: c[o], installers: _ };
				}
			};
			var n = { default: (k) => ({ initializer: "hydrated:" + k }) },
				c = { installJotaiDefaultStore: "JOTAI_INSTALLER" };
		}
		const exp = {};
		factory(exp);
		const res = exp.createInitializerInjector({ installers: ["EXTRA"] });
		console.log(res.id + "|" + res.hydration + "|" + res.installers.join(","));
	"#;
	let res = run_js(script, "airbnb_hoisted_var_shadow.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(
		res.logs,
		vec!["initializer|hydrated:injector-instances|JOTAI_INSTALLER,EXTRA"]
	);
}

#[test]
fn hoisted_var_inside_control_flow_and_outer_const_after_fn() {
	let script = r#"
		function testControlFlowVars() {
			const readIfVar = function() {
				const before = ifVar;
				{
					const ifVar = "inner_if";
					return before + ":" + ifVar;
				}
			};
			const readLoopVar = function() {
				const before = loopVar;
				{
					const loopVar = "inner_loop";
					return before + ":" + loopVar;
				}
			};
			const readTryVar = function() {
				const before = tryVar;
				try {
					const tryVar = "inner_try";
					return before + ":" + tryVar;
				} catch (e) {
					return "err";
				}
			};
			const readOuterConst = function() {
				const before = laterConst;
				{
					const laterConst = "inner_const";
					return before + ":" + laterConst;
				}
			};

			if (true) {
				var ifVar = "outer_if";
			}
			for (var loopVar = "outer_loop", i = 0; i < 1; i++) {}
			try {
				var tryVar = "outer_try";
			} finally {}
			const laterConst = "outer_const";

			return [
				readIfVar(),
				readLoopVar(),
				readTryVar(),
				readOuterConst(),
			].join("|");
		}
		console.log(testControlFlowVars());
	"#;
	let res = run_js(script, "hoisted_var_control_flow.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(
		res.logs,
		vec!["outer_if:inner_if|outer_loop:inner_loop|outer_try:inner_try|outer_const:inner_const"]
	);
}

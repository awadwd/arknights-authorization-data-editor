// 极简 property-based testing 框架（零依赖，node 直接跑）
// ---------------------------------------------------------------------------
// 不引 fast-check 的原因：这个仓库没有 devDependencies 的安装链路（node_modules 都没装），
// 而属性测试的价值在「跑起来、能复现、能收缩到最小反例」，不在库的 API 有多全。
//
// 能力：
//   · 生成器组合（int / num / str / bool / oneOf / arrayOf / record）
//   · 随机抽样 N 次，任何一次返回 false 或抛异常即判定失败
//   · 失败后自动 shrinking —— 沿 shrinks(v) 反复简化，直到所有候选都仍然失败，
//     得到「最小反例」。只报 "test failed" 的测试等于没写测试。
//   · 确定性种子：失败时打印 seed，用一个数字就能复现整轮。
//
// 用法：
//   import { run, G } from './pbt-runner.mjs';
//   run({ name: '排序是置换', gens: [G.arrayOf(G.feedback())], prop: (arr) => { ... } });
// ---------------------------------------------------------------------------

/** mulberry32：32 位确定性 PRNG，同一 seed 永远产出同一序列 */
export function makeRng(seed) {
	let a = seed >>> 0;
	return function rng() {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function pick(rng, arr) {
	return arr[Math.floor(rng() * arr.length) % arr.length];
}

/** 生成器：每个带 gen(rng) 与 shrinks(v)（返回更简单的候选数组） */
export const G = {
	int(min = -1e6, max = 1e6) {
		const g = (rng) => Math.floor(min + rng() * (max - min + 1));
		g.shrinks = (v) => {
			const out = [];
			if (v !== 0) out.push(0);
			if (Math.abs(v) > 1) out.push(Math.trunc(v / 2));
			if (v > min) out.push(min);
			return out;
		};
		return g;
	},

	/** 非负整数（时间戳用） */
	nat(max = 2e12) {
		const g = (rng) => Math.floor(rng() * max);
		g.shrinks = (v) => (v === 0 ? [] : [0, Math.trunc(v / 2), Math.trunc(v / 10)]);
		return g;
	},

	num(min = -1e6, max = 1e6) {
		const g = (rng) => min + rng() * (max - min);
		g.shrinks = (v) => (v === 0 ? [] : [0, v / 2]);
		return g;
	},

	bool() {
		const g = (rng) => rng() < 0.5;
		g.shrinks = (v) => (v ? [false] : []);
		return g;
	},

	/** 随机字符串：含空串、纯数字、日期串、脏字符 */
	str(maxLen = 16) {
		const POOL = ['', '0', '1', '12', '2026-12-09', '2026-12-09T11:32:00.000Z', 'x',
			' ', '  ', 'abc', '-1', '1e12', '9999999999', '1000000000000',
			'null', 'undefined', 'NaN', '\\', '&', '?', 'https://wsrv.nl/?url='];
		const g = (rng) => {
			const n = Math.floor(rng() * 4);
			if (n === 0) return pick(rng, POOL);
			let s = '';
			const len = Math.floor(rng() * maxLen);
			for (let i = 0; i < len; i++) s += String.fromCharCode(32 + Math.floor(rng() * 95));
			return s;
		};
		g.shrinks = (v) => (v === '' ? [] : ['', v.slice(0, Math.floor(v.length / 2))]);
		return g;
	},

	oneOf(...opts) {
		const g = (rng) => pick(rng, opts)(rng);
		g.shrinks = (v) => {
			for (const o of opts) {
				if (o.shrinks) {
					const c = o.shrinks(v);
					if (c && c.length) return c;
				}
			}
			return [];
		};
		return g;
	},

	arrayOf(elem, maxLen = 8) {
		const g = (rng) => {
			const n = Math.floor(rng() * (maxLen + 1));
			const out = [];
			for (let i = 0; i < n; i++) out.push(elem(rng));
			return out;
		};
		g.shrinks = (v) => {
			if (!v.length) return [];
			const out = [[]];
			if (v.length > 1) out.push(v.slice(0, Math.floor(v.length / 2)));
			if (elem.shrinks) {
				for (let i = 0; i < v.length; i++) {
					const c = elem.shrinks(v[i]);
					if (c && c.length) {
						const cp = v.slice();
						cp[i] = c[0];
						out.push(cp);
					}
				}
			}
			return out;
		};
		return g;
	},

	record(spec) {
		const keys = Object.keys(spec);
		const g = (rng) => {
			const o = {};
			for (const k of keys) o[k] = spec[k](rng);
			return o;
		};
		g.shrinks = (v) => {
			const out = [];
			for (const k of keys) {
				const s = spec[k].shrinks;
				if (!s) continue;
				const c = s(v[k]);
				if (c && c.length) {
					const cp = Object.assign({}, v);
					cp[k] = c[0];
					out.push(cp);
				}
			}
			return out;
		};
		return g;
	},
};

function deepEqual(a, b) {
	if (a === b) return true;
	if (typeof a !== typeof b) return false;
	if (a === null || b === null || typeof a !== 'object') return false;
	const ka = Object.keys(a);
	const kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	for (const k of ka) if (!deepEqual(a[k], b[k])) return false;
	return true;
}

function show(v, depth = 0) {
	if (depth > 3) return '…';
	if (typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'function') return '[fn]';
	if (Array.isArray(v)) return '[' + v.map((x) => show(x, depth + 1)).join(', ') + ']';
	if (v && typeof v === 'object') {
		return '{' + Object.keys(v).map((k) => k + ': ' + show(v[k], depth + 1)).join(', ') + '}';
	}
	return String(v);
}

/**
 * 跑一个属性。
 * @param {{name:string, gens:Function[], prop:Function, runs?:number, seed?:number, quiet?:boolean}} spec
 * @returns {{name:string, ok:boolean, runs:number, counterexample?:any[], error?:string, shrinks?:number, seed:number}}
 */
export function run(spec) {
	const runs = spec.runs || 400;
	const seed = spec.seed === undefined ? (Math.floor(Math.random() * 1e9) + 1) : spec.seed;
	const rng = makeRng(seed);
	const gens = spec.gens || [];

	const test = (args) => {
		try {
			return spec.prop(...args) !== false;
		} catch (e) {
			return { ok: false, err: e };
		}
	};

	for (let i = 0; i < runs; i++) {
		const args = gens.map((g) => g(rng));
		const r = test(args);
		const passed = r === true || typeof r === 'object' && r.ok !== false;
		if (passed) continue;

		// ---- shrinking ----
		let best = args;
		let bestErr = (typeof r === 'object' && r.err) || null;
		let improved = true;
		let steps = 0;
		while (improved && steps < 200) {
			improved = false;
			steps++;
			for (let gi = 0; gi < gens.length; gi++) {
				const s = gens[gi].shrinks;
				if (!s) continue;
				const cands = s(best[gi]) || [];
				for (const c of cands) {
					const next = best.slice();
					next[gi] = c;
					const nr = test(next);
					const nPassed = nr === true || (typeof nr === 'object' && nr.ok !== false);
					if (!nPassed) {
						best = next;
						bestErr = (typeof nr === 'object' && nr.err) || null;
						improved = true;
						break;
					}
				}
				if (improved) break;
			}
		}

		return {
			name: spec.name,
			ok: false,
			runs: i + 1,
			counterexample: best,
			error: bestErr ? String(bestErr && bestErr.message || bestErr) : '属性返回 false',
			shrinks: steps,
			seed,
		};
	}

	return { name: spec.name, ok: true, runs, seed };
}

/** 一批属性跑完统一打印，返回失败数 */
export function suite(name, specs) {
	let failed = 0;
	console.log('\n▌' + name);
	for (const s of specs) {
		const r = run(s);
		if (r.ok) {
			console.log('  ✓ ' + r.name + '  (' + r.runs + ' 例, seed=' + r.seed + ')');
		} else {
			failed++;
			console.log('  ✗ ' + r.name + '  (' + r.runs + ' 例, seed=' + r.seed + ')');
			console.log('    反例: ' + r.counterexample.map((x, i) => '#arg' + i + '=' + show(x)).join('\n          '));
			console.log('    原因: ' + r.error);
			console.log('    收缩: ' + r.shrinks + ' 步');
		}
	}
	return failed;
}

export { deepEqual, show };

// QQ 开放平台 Webhook 签名（Ed25519 / RFC 8032）——零依赖实现，只用 WebCrypto 的 SHA-512。
// 之所以自己实现：QQ 的回调用 Bot Secret 前 32 字节（不足则重复拼接）当 seed，
// Workers 的 WebCrypto 不支持 raw 私钥导入 Ed25519；纯 JS 版本同时用于「回调地址验证」(op 13)
// 和「事件推送验签」（QQ 的 Ed25519 签名是确定性的，重算签名比对即可，无需导出公钥）。

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const D = mod(-121665n * modInv(121666n, P));
const Bx = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
const By = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;
const B = [Bx, By, 1n, (Bx * By) % P];
const IDENT = [0n, 1n, 1n, 0n];

function mod(a, m = P) { const r = a % m; return r >= 0n ? r : r + m; }
function modInv(a, m = P) {
  // 费马小定理（m 为素数）
  let res = 1n, base = mod(a, m), e = m - 2n;
  while (e > 0n) {
    if (e & 1n) res = (res * base) % m;
    base = (base * base) % m;
    e >>= 1n;
  }
  return res;
}

function pointAdd(p1, p2) {
  const [X1, Y1, Z1, T1] = p1;
  const [X2, Y2, Z2, T2] = p2;
  const A = mod((Y1 - X1) * (Y2 - X2));
  const Bv = mod((Y1 + X1) * (Y2 + X2));
  const C = mod(T1 * 2n * D * T2);
  const Dv = mod(Z1 * 2n * Z2);
  const E = mod(Bv - A);
  const F = mod(Dv - C);
  const G = mod(Dv + C);
  const H = mod(Bv + A);
  return [mod(E * F), mod(G * H), mod(F * G), mod(E * H)];
}

function pointDouble(p) { return pointAdd(p, p); }

function scalarMul(pt, e) {
  let R = IDENT;
  let Q = pt;
  let k = e;
  while (k > 0n) {
    if (k & 1n) R = pointAdd(R, Q);
    Q = pointDouble(Q);
    k >>= 1n;
  }
  return R;
}

function encodePoint(pt) {
  const [X, Y, Z] = pt;
  const zInv = modInv(Z);
  const x = mod(X * zInv);
  const y = mod(Y * zInv);
  const out = new Uint8Array(32);
  let v = y;
  for (let i = 0; i < 32; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  if (x & 1n) out[31] |= 0x80;
  return out;
}

function bytesToBigLE(bytes) {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
  return v;
}

function bigToBytesLE(v, len) {
  const out = new Uint8Array(len);
  let x = v;
  for (let i = 0; i < len; i++) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
}

function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

async function sha512(bytes) {
  const buf = await crypto.subtle.digest('SHA-512', bytes);
  return new Uint8Array(buf);
}

/** 按 QQ 文档：Bot Secret 反复重复直到 >=32 字节，截取前 32 字节作为 Ed25519 seed */
export function seedFromSecret(secret) {
  const raw = new TextEncoder().encode(String(secret || ''));
  if (!raw.length) throw new Error('empty_secret');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = raw[i % raw.length];
  return out;
}

/** 用 Bot Secret 对消息做 Ed25519 签名，返回 128 位十六进制字符串 */
export async function signQqMessage(secret, message) {
  const seed = seedFromSecret(secret);
  const msg = typeof message === 'string' ? new TextEncoder().encode(message) : message;
  const h = await sha512(seed);
  const a = h.slice(0, 32);
  a[0] &= 248;
  a[31] &= 127;
  a[31] |= 64;
  const aScalar = bytesToBigLE(a);
  const prefix = h.slice(32);
  const pub = encodePoint(scalarMul(B, aScalar));
  const rHash = await sha512(concatBytes(prefix, msg));
  const r = mod(bytesToBigLE(rHash), L);
  const R = encodePoint(scalarMul(B, r));
  const kHash = await sha512(concatBytes(R, pub, msg));
  const k = mod(bytesToBigLE(kHash), L);
  const S = mod(r + mod(k * aScalar, L), L);
  return bytesToHex(concatBytes(R, bigToBytesLE(S, 32)));
}

export function timingSafeEqualHex(a, b) {
  const x = String(a || '').toLowerCase();
  const y = String(b || '').toLowerCase();
  if (!x || !y || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

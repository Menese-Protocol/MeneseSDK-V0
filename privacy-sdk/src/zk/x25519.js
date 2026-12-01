// The shared key of many note envelopes at once, each equal to what `nacl.box.before(ephPk, sk)` gives.
//
// Finding the account's notes takes one X25519 per note in the log. tweetnacl does it in JavaScript on
// the page's thread; the browser's own X25519 (Web Crypto) does it natively and off that thread. The
// box key is then HSalsa20 of the X25519 output, as in NaCl's crypto_box_beforenm.
//
// Web Crypto refuses an all-zero X25519 output (RFC 7748 section 6.1), which a low-order public key
// gives; tweetnacl does not refuse it. So any key Web Crypto refuses is computed by tweetnacl instead,
// and every result is the one tweetnacl would give. Where Web Crypto has no X25519, tweetnacl does all.
import nacl from "tweetnacl";

const SIGMA = new Uint8Array([101, 120, 112, 97, 110, 100, 32, 51, 50, 45, 98, 121, 116, 101, 32, 107]); // "expand 32-byte k"
const ZERO16 = new Uint8Array(16);
// PKCS #8 for an X25519 private key: the fixed header, then the 32 key bytes (RFC 8410).
const PKCS8_HEAD = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
// Keys computed per batch: each batch is awaited, so the page stays responsive between batches.
const BATCH = 256;

function boxKey(x25519Output) {
  const out = new Uint8Array(32);
  nacl.lowlevel.crypto_core_hsalsa20(out, ZERO16, x25519Output, SIGMA);
  return out;
}

async function nativePrivateKey(subtle, sk) {
  if (!subtle || sk.length !== 32) return null;
  const der = new Uint8Array(PKCS8_HEAD.length + 32);
  der.set(PKCS8_HEAD, 0);
  der.set(sk, PKCS8_HEAD.length);
  try {
    return await subtle.importKey("pkcs8", der, { name: "X25519" }, false, ["deriveBits"]);
  } catch {
    return null;
  }
}

/// The box key for each public key in `ephPks` (32-byte Uint8Arrays) under the secret key `sk`, in order.
/// `subtle` is for tests; by default the platform's Web Crypto.
export async function boxKeys(ephPks, sk, { subtle = globalThis.crypto?.subtle } = {}) {
  const priv = await nativePrivateKey(subtle, sk);
  if (priv === null) return ephPks.map((pk) => nacl.box.before(pk, sk));
  const out = new Array(ephPks.length);
  const one = async (i) => {
    try {
      const pub = await subtle.importKey("raw", ephPks[i], { name: "X25519" }, false, []);
      out[i] = boxKey(new Uint8Array(await subtle.deriveBits({ name: "X25519", public: pub }, priv, 256)));
    } catch {
      out[i] = nacl.box.before(ephPks[i], sk);
    }
  };
  for (let s = 0; s < ephPks.length; s += BATCH) {
    const jobs = [];
    for (let i = s; i < Math.min(s + BATCH, ephPks.length); i++) jobs.push(one(i));
    await Promise.all(jobs);
  }
  return out;
}

// What a host does: a key, and tokens signed with it.
export type Key = { public: string; private: CryptoKey };
const encoded = (data: string | ArrayBuffer) => Buffer.from(data as string).toString("base64url");
export async function newKey(): Promise<Key> { const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair; return { public: encoded(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer), private: pair.privateKey }; }
export async function signed(key: Key, claims: object, { header = {} }: { header?: object } = {}) {
  const text = `${encoded(JSON.stringify({ alg: "EdDSA", typ: "JWT", ...header }))}.${encoded(JSON.stringify(claims))}`;
  return `${text}.${encoded(await crypto.subtle.sign("Ed25519", key.private, new TextEncoder().encode(text)))}`;
}
export const claimsFor = (over: object = {}, now = Date.now()) => { const iat = Math.floor(now / 1000); return { iss: "matrix", aud: "", sub: "ann", sid: "sess-1", rev: 1, spend: 1_000_000, iat, exp: iat + 600, ...over }; };
/** Always the same key, so that the configuration of the tests can name it. */
export async function testKey(): Promise<Key> {
  const key = await crypto.subtle.importKey("pkcs8", Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 7)]), "Ed25519", true, ["sign"]);
  return { public: (await crypto.subtle.exportKey("jwk", key) as { x: string }).x, private: key };
}

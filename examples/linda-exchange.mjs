import { createECDH, hkdfSync, randomBytes } from "node:crypto";

// The advertised instance is the worker's public key. The workspace pins it
// when consent is granted and generates a fresh key pair for each invitation.
export function exchange() {
  const pair = createECDH("prime256v1");
  const publicKey = pair.generateKeys("base64url", "compressed");
  function channel(peer, turn) {
    const secret = pair.computeSecret(peer, "base64url");
    const key = direction => crypto.subtle.importKey("raw",
      hkdfSync("sha256", secret, turn, "linda/" + direction, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
    return {
      async seal(direction, value) {
        const iv = randomBytes(12);
        const bytes = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(direction), Buffer.from(JSON.stringify(value)));
        return Buffer.concat([iv, Buffer.from(bytes)]).toString("base64url");
      },
      async open(direction, value) {
        const bytes = Buffer.from(value, "base64url");
        const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) },
          await key(direction), bytes.subarray(12));
        return JSON.parse(new TextDecoder().decode(data));
      },
    };
  }
  return { publicKey, channel };
}

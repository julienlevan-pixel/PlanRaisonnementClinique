import { createPrivateKey, randomUUID, sign } from "node:crypto";

export function revealTicket(launchId: string) {
  const url = process.env.PRC_REVEAL_URL;
  const apiKey = process.env.PRC_REVEAL_PUBLIC_KEY;
  if (!url || !apiKey) return null;
  const origin = new URL(url);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
  if (origin.protocol !== "https:" && !(local && origin.protocol === "http:"))
    return null;
  if (origin.origin !== url) return null;
  // A misconfigured server key must never be echoed into a browser response.
  if (!apiKey.startsWith("sb_publishable_")) {
    try {
      if (
        JSON.parse(Buffer.from(apiKey.split(".")[1], "base64url").toString())
          .role !== "anon"
      )
        return null;
    } catch {
      return null;
    }
  }
  const key = process.env.PRC_REVEAL_ES256_PEM;
  const kid = process.env.PRC_REVEAL_KID;
  if (!key || !kid) return null;
  const iat = Math.floor(Date.now() / 1000);
  const topic = "prc:reveal:" + launchId;
  const pack = (v: object) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const input =
    pack({ alg: "ES256", typ: "JWT", kid }) +
    "." +
    pack({
      role: "prc_reveal_listener",
      sub: randomUUID(),
      aud: "authenticated",
      iss: url + "/auth/v1",
      iat,
      exp: iat + 120,
      prc_topic: topic,
    });
  const signer = createPrivateKey(key.replace(/\\n/g, "\n"));
  if (signer.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
  const signature = sign("sha256", Buffer.from(input), {
    key: signer,
    dsaEncoding: "ieee-p1363",
  });
  return {
    url,
    apiKey,
    topic,
    token: input + "." + signature.toString("base64url"),
    expiresAt: (iat + 120) * 1000,
  };
}

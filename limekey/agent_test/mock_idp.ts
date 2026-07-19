import * as http from "node:http";
import * as jose from "jose";

export async function createMockIdp(port: number) {
  // Generate a key pair
  const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
  const publicJwk = await jose.exportJWK(publicKey);
  const jwksJson = JSON.stringify({ keys: [{ ...publicJwk, kid: "key-1", alg: "RS256", use: "sig" }] });

  const server = http.createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(jwksJson);
    } else {
      res.writeHead(404).end();
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve());
  });

  return {
    server,
    privateKey,
    async mintToken(sub: string, agentId: string, audience: string, issuer: string, isExpired = false) {
      const now = Math.floor(Date.now() / 1000);
      return await new jose.SignJWT({
        sub,
        agent_id: agentId,
        aud: audience,
        iss: issuer,
        iat: now - 100,
        exp: isExpired ? now - 10 : now + 3600,
      })
        .setProtectedHeader({ alg: "RS256", kid: "key-1" })
        .sign(privateKey);
    }
  };
}

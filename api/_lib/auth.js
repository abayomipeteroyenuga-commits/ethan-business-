import { createRemoteJWKSet, jwtVerify } from "jose";

let jwks;

export async function requireUser(req) {
  const header = req.headers.authorization || req.headers.Authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) {
    const error = new Error("Please sign in to continue.");
    error.status = 401;
    throw error;
  }
  if (!process.env.NEON_AUTH_JWKS_URL || !process.env.NEON_AUTH_BASE_URL) {
    const error = new Error("Neon authentication is not configured.");
    error.status = 503;
    throw error;
  }
  if (!jwks) jwks = createRemoteJWKSet(new URL(process.env.NEON_AUTH_JWKS_URL));
  const { payload } = await jwtVerify(token, jwks, { issuer: process.env.NEON_AUTH_BASE_URL });
  if (!payload.sub) {
    const error = new Error("The authentication token is invalid.");
    error.status = 401;
    throw error;
  }
  return { id: String(payload.sub), email: payload.email || "", name: payload.name || "" };
}

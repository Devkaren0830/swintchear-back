import { describe, it, expect } from "vitest";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET || "test_secret_for_testing_only";

function generateToken(userData) {
  const payload = { id: userData.id, phone: userData.phone, name: userData.name ?? null };
  return "Bearer " + jwt.sign(payload, JWT_SECRET, { expiresIn: "15d" });
}

function generateAdminToken(adminData) {
  const payload = { id: adminData.id, username: adminData.username, role: "admin" };
  return "Bearer " + jwt.sign(payload, JWT_SECRET, { expiresIn: "1d" });
}

function decodeToken(token) {
  const clean = token.startsWith("Bearer ") ? token.slice(7) : token;
  return jwt.verify(clean, JWT_SECRET);
}

describe("JWT Token Generation", () => {
  it("debe generar un token válido para usuario", () => {
    const token = generateToken({ id: 1, phone: "+573001234567", name: "Test" });
    expect(token).toBeTruthy();
    expect(token.startsWith("Bearer ")).toBe(true);
  });

  it("debe generar un token válido para admin", () => {
    const token = generateAdminToken({ id: 1, username: "admin" });
    expect(token).toBeTruthy();
    expect(token.startsWith("Bearer ")).toBe(true);
  });
});

describe("JWT Token Verification", () => {
  it("debe decodificar un token válido", () => {
    const payload = { id: 1, phone: "+573001234567", name: "Test" };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: "15d" });
    const decoded = decodeToken(token);
    expect(decoded.id).toBe(1);
    expect(decoded.phone).toBe("+573001234567");
  });

  it("debe rechazar un token inválido", () => {
    expect(() => decodeToken("Bearer invalid_token")).toThrow();
  });

  it("debe rechazar un token expirado", () => {
    const token = jwt.sign({ id: 1 }, JWT_SECRET, { expiresIn: "0s" });
    // Esperar 1 segundo para que expire
    return new Promise((resolve) => {
      setTimeout(() => {
        expect(() => decodeToken(token)).toThrow();
        resolve();
      }, 1100);
    });
  });

  it("debe manejar tokens con prefijo Bearer", () => {
    const token = jwt.sign({ id: 1, phone: "+573001234567" }, JWT_SECRET, { expiresIn: "15d" });
    const decoded = decodeToken("Bearer " + token);
    expect(decoded.id).toBe(1);
  });

  it("debe manejar tokens sin prefijo Bearer", () => {
    const token = jwt.sign({ id: 1, phone: "+573001234567" }, JWT_SECRET, { expiresIn: "15d" });
    const decoded = decodeToken(token);
    expect(decoded.id).toBe(1);
  });
});

describe("JWT Admin Role", () => {
  it("debe incluir role admin en el token", () => {
    const token = generateAdminToken({ id: 1, username: "admin" });
    const decoded = decodeToken(token);
    expect(decoded.role).toBe("admin");
  });

  it("debe rechazar token de usuario como admin", () => {
    const token = generateToken({ id: 1, phone: "+573001234567" });
    const decoded = decodeToken(token);
    expect(decoded.role).toBeUndefined();
  });
});

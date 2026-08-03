import jwt from "jsonwebtoken";
import dotenv from "dotenv";
dotenv.config();

/**
 * Genera un JWT con los datos del usuario.
 * @param {{ id, phone, name }} userData
 * @returns {string} "Bearer <token>"
 */
export const generateToken = (userData) => {
  try {
    const payload = {
      id: userData.id,
      phone: userData.phone,
      name: userData.name ?? null,
    };

    const token = jwt.sign(payload, process.env.secret_key, {
      expiresIn: "15d",
    });

    return "Bearer " + token;
  } catch (error) {
    console.error("generateToken error:", error);
    return false;
  }
};

/**
 * Decodifica y verifica un JWT.
 * @param {string} token - con o sin el prefijo "Bearer "
 * @returns {object|false} payload decodificado o false si inválido
 */
export const decodeToken = (token) => {
  try {
    const clean = token.startsWith("Bearer ") ? token.slice(7) : token;
    return jwt.verify(clean, process.env.secret_key);
  } catch (error) {
    return false;
  }
};

/**
 * Middleware de Express para rutas protegidas.
 * Adjunta el payload al req.user y llama a next().
 */
export const checkToken = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({
        success: false,
        message: "Token no proporcionado",
      });
    }

    const payload = decodeToken(authHeader);

    if (!payload) {
      return res.status(401).json({
        success: false,
        message: "Token inválido o expirado",
      });
    }

    req.user = payload; // disponible en el siguiente handler
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Error al verificar el token",
    });
  }
};

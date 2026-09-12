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

    const token = jwt.sign(payload, process.env.JWT_SECRET, {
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
    return jwt.verify(clean, process.env.JWT_SECRET);
  } catch (error) {
    return false;
  }
};

/**
 * Genera un JWT para administradores con rol "admin".
 * @param {{ id, username }} adminData
 * @returns {string} "Bearer <token>"
 */
export const generateAdminToken = (adminData) => {
  try {
    const payload = {
      id: adminData.id,
      username: adminData.username,
      role: "admin",
    };

    const token = jwt.sign(payload, process.env.JWT_SECRET, {
      expiresIn: "1d",
    });

    return "Bearer " + token;
  } catch (error) {
    console.error("generateAdminToken error:", error);
    return false;
  }
};

/**
 * Middleware de Express para rutas solo de administradores.
 * Verifica que el token sea válido y tenga role "admin".
 */
export const checkAdminToken = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({
        success: false,
        message: "Token de administrador no proporcionado",
      });
    }

    const payload = decodeToken(authHeader);

    if (!payload || payload.role !== "admin") {
      return res.status(401).json({
        success: false,
        message: "Acceso restringido a administradores",
      });
    }

    req.admin = payload;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Error al verificar el token",
    });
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

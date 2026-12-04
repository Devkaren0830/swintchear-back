import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import pool from "./db.js";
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
      expiresIn: "30d",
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
export const checkToken = async (req, res, next) => {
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

    if (payload.role !== "admin") {
      if (payload.id == null || typeof payload.phone !== "string") {
        return res.status(401).json({
          success: false,
          message: "La sesión no identifica una cuenta válida.",
        });
      }
      const [users] = await pool.execute(
        "SELECT account_status FROM Users WHERE id = ? AND phone = ?",
        [payload.id, payload.phone],
      );
      if (users.length === 0) {
        return res.status(401).json({
          success: false,
          message: "La cuenta de esta sesión ya no existe.",
        });
      }
      if (users[0].account_status === "blocked") {
        return res.status(403).json({
          success: false,
          message: "Esta cuenta está bloqueada. Contacta al administrador.",
        });
      }
      if (users[0].account_status !== "active") {
        return res.status(403).json({
          success: false,
          message: "Esta cuenta no está activa.",
        });
      }
    }

    req.user = payload; // disponible en el siguiente handler
    next();
  } catch (error) {
    console.error("checkToken error:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo verificar la sesión.",
    });
  }
};

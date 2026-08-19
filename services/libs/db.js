import mysql from "mysql2/promise";
import dotenv from "dotenv";
import Utils_DB from "../utils/utils_db.js";

dotenv.config();

// Detectamos si estamos en producción (ej. desplegado en Render/Railway)
const isProduction = process.env.NODE_ENV === "production";

// Pool de conexiones — reutiliza conexiones en lugar de abrir una nueva por cada query
const pool = mysql.createPool({
  host: isProduction ? process.env.DB_HOST : "localhost",
  port: isProduction ? process.env.DB_PORT : 3306,
  user: isProduction ? process.env.DB_USER : "root",
  password: isProduction ? process.env.DB_PASSWORD : "123456",
  database: isProduction ? process.env.DB_NAME : "Swinchear",
  waitForConnections: true,
  connectionLimit: 10, // máximo de conexiones simultáneas
  queueLimit: 0, // sin límite en la cola de espera
  // Solo aplicamos SSL si estamos en producción
  ...(isProduction && {
    ssl: {
      rejectUnauthorized: true,
    },
  }),
});

const tables = async () => {
  const db = new Utils_DB(pool);

  // Tabla de usuarios
  await db.peticion(
    "CREATE_TABLE",
    "Users",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    phone VARCHAR(20) NOT NULL UNIQUE,
    otp_code TEXT DEFAULT NULL,
    account_status ENUM('pending', 'active', 'blocked') DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    name VARCHAR(255) DEFAULT NULL,
    profile_pic TEXT DEFAULT NULL,
    last_seen TIMESTAMP NULL DEFAULT NULL`,
  );

  // Asegurarnos de añadir la columna profile_pic en tablas existentes (ignora el error si ya existe)
  try {
    const conn = await pool.getConnection();
    await conn.query(
      "ALTER TABLE Users ADD COLUMN profile_pic TEXT DEFAULT NULL;",
    );
    conn.release();
  } catch (err) {
    // Si la columna ya existe, MySQL arrojará un error que ignoramos de manera segura
  }

  // Tabla de mensajes del chat
  await db.peticion(
    "CREATE_TABLE",
    "Messages",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    sender_phone VARCHAR(20) NOT NULL,
    receiver_phone VARCHAR(20) NOT NULL,
    text TEXT NOT NULL,
    type VARCHAR(20) DEFAULT 'text',
    audio TEXT DEFAULT NULL,
    images JSON DEFAULT NULL,
    videos JSON DEFAULT NULL,
    is_read TINYINT(1) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
  );

  // Agregar columna is_read si no existe
  try {
    const conn = await pool.getConnection();
    await conn.query(
      "ALTER TABLE Messages ADD COLUMN is_read TINYINT(1) DEFAULT 0;",
    );
    conn.release();
  } catch (err) {
    // Si la columna ya existe, MySQL arrojará un error que ignoramos
  }

  // Tabla de contactos guardados
  await db.peticion(
    "CREATE_TABLE",
    "Contacts",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    user_phone VARCHAR(20) NOT NULL,
    contact_phone VARCHAR(20) NOT NULL,
    contact_name VARCHAR(255) NOT NULL,
    workspace VARCHAR(50) DEFAULT 'personal',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY unique_user_contact (user_phone, contact_phone)`,
  );

  // Tabla de configuración de notificaciones por workspace
  await db.peticion(
    "CREATE_TABLE",
    "NotificationSettings",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    user_phone VARCHAR(20) NOT NULL,
    workspace VARCHAR(50) NOT NULL,
    enabled TINYINT(1) DEFAULT 1,
    days VARCHAR(64) DEFAULT 'mon,tue,wed,thu,fri,sat,sun',
    start_time VARCHAR(5) DEFAULT '00:00',
    end_time VARCHAR(5) DEFAULT '23:59',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY unique_user_workspace (user_phone, workspace)`,
  );

  // Tabla de respuestas rápidas personalizadas
  await db.peticion(
    "CREATE_TABLE",
    "QuickReplies",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    user_phone VARCHAR(20) NOT NULL,
    emoji VARCHAR(10) DEFAULT '💬',
    text TEXT NOT NULL,
    workspace VARCHAR(50) DEFAULT 'general',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_phone) REFERENCES Users(phone) ON DELETE CASCADE`,
  );

  // Tabla de administradores
  await db.peticion(
    "CREATE_TABLE",
    "Admins",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(50) NOT NULL UNIQUE,
    password VARCHAR(255) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`
  );

  try {
    const conn = await pool.getConnection();
    const [rows] = await conn.query("SELECT COUNT(*) as count FROM Admins");
    if (rows[0].count === 0) {
      await conn.query("INSERT INTO Admins (username, password) VALUES (?, ?)", ["admin", "123456"]);
      console.log("✅ Creado usuario administrador por defecto (admin / 123456)");
    }
    conn.release();
  } catch (err) {
    console.error("Error al crear admin por defecto:", err.message);
  }

  // Tabla de autenticación de WhatsApp (Baileys auth state)
  await db.peticion(
    "CREATE_TABLE",
    "WhatsAppAuth",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    data_key VARCHAR(255) NOT NULL UNIQUE,
    data_type VARCHAR(50) NOT NULL,
    data_value LONGTEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_data_type (data_type)`
  );

  console.log("✅ Tablas verificadas/creadas correctamente");
};
// Verificar la conexión al iniciar
pool
  .getConnection()
  .then((conn) => {
    tables();
    console.log("✅ MySQL conectado correctamente →", process.env.DB_NAME);
    conn.release(); // liberar la conexión de vuelta al pool
  })
  .catch((err) => {
    console.error("❌ Error al conectar con MySQL:", err.message);
    process.exit(1); // detener el servidor si no hay BD
  });

export default pool;

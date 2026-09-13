import mysql from "mysql2/promise";
import bcrypt from "bcrypt";
import dotenv from "dotenv";
import Utils_DB from "../utils/utils_db.js";

dotenv.config();

const SALT_ROUNDS = 10;

// Si DB_HOST está definido, usamos variables de entorno (producción/Render)
// Si no, usamos localhost por socket (desarrollo)
const useProductionDB = !!process.env.DB_HOST;

// Pool de conexiones — reutiliza conexiones en lugar de abrir una nueva por cada query
const pool = mysql.createPool({
  ...(useProductionDB
    ? {
        host: process.env.DB_HOST,
        port: parseInt(process.env.DB_PORT || "3306"),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        ssl: { rejectUnauthorized: false },
      }
    : {
        socketPath: "/var/run/mysqld/mysqld.sock",
        user: process.env.DB_USER || "root",
        password: process.env.DB_PASSWORD || "",
        database: process.env.DB_NAME || "Swinchear",
      }),
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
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
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.query(
      "ALTER TABLE Users ADD COLUMN profile_pic TEXT DEFAULT NULL;",
    );
  } catch (err) {
    // Si la columna ya existe, MySQL arrojará un error que ignoramos de manera segura
  } finally {
    conn?.release();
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
    client_message_id VARCHAR(100) DEFAULT NULL,
    is_read TINYINT(1) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY unique_client_message (sender_phone, client_message_id)`,
  );

  // Agregar columna is_read si no existe
  conn = null;
  try {
    conn = await pool.getConnection();
    await conn.query(
      "ALTER TABLE Messages ADD COLUMN is_read TINYINT(1) DEFAULT 0;",
    );
  } catch (err) {
    // Si la columna ya existe, MySQL arrojará un error que ignoramos
  } finally {
    conn?.release();
  }

  // ── Migraciones Messages ──────────────────────────────────────────
  const messageMigrations = [
    "ALTER TABLE Messages ADD COLUMN edited_at TIMESTAMP NULL DEFAULT NULL;",
    "ALTER TABLE Messages ADD COLUMN files JSON DEFAULT NULL;",
    "ALTER TABLE Messages ADD COLUMN reply_to_id INT DEFAULT NULL;",
    "ALTER TABLE Messages ADD COLUMN client_message_id VARCHAR(100) DEFAULT NULL;",
    "ALTER TABLE Messages ADD UNIQUE KEY unique_client_message (sender_phone, client_message_id);",
  ];
  for (const sql of messageMigrations) {
    conn = null;
    try {
      conn = await pool.getConnection();
      await conn.query(sql);
    } catch (err) {
      /* columna ya existe */
    } finally {
      conn?.release();
    }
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
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`,
  );

  try {
    conn = await pool.getConnection();
    const adminUsername = process.env.ADMIN_USERNAME || "admin";
    const adminPassword = process.env.ADMIN_PASSWORD;

    if (adminPassword) {
      const hashedPassword = await bcrypt.hash(adminPassword, SALT_ROUNDS);
      await conn.query(
        `INSERT INTO Admins (username, password) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE password = VALUES(password)`,
        [adminUsername, hashedPassword],
      );
      console.log(
        `✅ Administrador ${adminUsername} configurado desde ADMIN_PASSWORD`,
      );
    } else {
      const [rows] = await conn.query("SELECT COUNT(*) as count FROM Admins");
      if (rows[0].count === 0) {
        console.warn(
          "⚠️ No se creó el administrador: define ADMIN_PASSWORD en el entorno",
        );
      }
    }
  } catch (err) {
    console.error("Error al crear admin por defecto:", err.message);
  } finally {
    conn?.release();
  }

  // Tabla de grupos
  await db.peticion(
    "CREATE_TABLE",
    "`Groups`",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    description TEXT DEFAULT NULL,
    avatar TEXT DEFAULT NULL,
    workspace VARCHAR(50) DEFAULT 'personal',
    created_by VARCHAR(20) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (created_by) REFERENCES Users(phone) ON DELETE CASCADE`,
  );

  // Migración: agregar columna workspace si no existe
  try {
    await pool.execute(
      "ALTER TABLE `Groups` ADD COLUMN workspace VARCHAR(50) DEFAULT 'personal' AFTER avatar",
    );
  } catch (err) {
    // La columna ya existe, ignorar error
    if (!err.message.includes("Duplicate column")) {
      console.error("Error al agregar workspace a Groups:", err.message);
    }
  }

  // Tabla de miembros de grupo
  await db.peticion(
    "CREATE_TABLE",
    "GroupMembers",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    group_id INT NOT NULL,
    user_phone VARCHAR(20) NOT NULL,
    role ENUM('admin', 'member') DEFAULT 'member',
    can_add_members TINYINT(1) DEFAULT 0,
    joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (group_id) REFERENCES \`Groups\`(id) ON DELETE CASCADE,
    FOREIGN KEY (user_phone) REFERENCES Users(phone) ON DELETE CASCADE,
    UNIQUE KEY unique_group_member (group_id, user_phone)`,
  );

  // Tabla de mensajes de grupo
  await db.peticion(
    "CREATE_TABLE",
    "GroupMessages",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    group_id INT NOT NULL,
    sender_phone VARCHAR(20) NOT NULL,
    text TEXT NOT NULL,
    type VARCHAR(20) DEFAULT 'text',
    audio TEXT DEFAULT NULL,
    images JSON DEFAULT NULL,
    videos JSON DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (group_id) REFERENCES \`Groups\`(id) ON DELETE CASCADE,
    FOREIGN KEY (sender_phone) REFERENCES Users(phone) ON DELETE CASCADE`,
  );

  // ── Migraciones GroupMessages ─────────────────────────────────────
  const groupMsgMigrations = [
    "ALTER TABLE GroupMessages ADD COLUMN edited_at TIMESTAMP NULL DEFAULT NULL;",
    "ALTER TABLE GroupMessages ADD COLUMN files JSON DEFAULT NULL;",
    "ALTER TABLE GroupMessages ADD COLUMN reply_to_id INT DEFAULT NULL;",
  ];
  for (const sql of groupMsgMigrations) {
    conn = null;
    try {
      conn = await pool.getConnection();
      await conn.query(sql);
    } catch (err) {
      /* columna ya existe */
    } finally {
      conn?.release();
    }
  }

  // Tabla de lecturas de mensajes de grupo
  await db.peticion(
    "CREATE_TABLE",
    "GroupMessageReadStatus",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    message_id INT NOT NULL,
    user_phone VARCHAR(20) NOT NULL,
    read_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (message_id) REFERENCES GroupMessages(id) ON DELETE CASCADE,
    FOREIGN KEY (user_phone) REFERENCES Users(phone) ON DELETE CASCADE,
    UNIQUE KEY unique_msg_reader (message_id, user_phone)`,
  );

  // Tabla de autenticación de WhatsApp (Baileys auth state)
  await db.peticion(
    "CREATE_TABLE",
    "WhatsAppAuth",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    session_id VARCHAR(191) NOT NULL DEFAULT 'central',
    data_key VARCHAR(255) NOT NULL UNIQUE,
    data_type VARCHAR(50) NOT NULL,
    data_value LONGTEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_data_type (data_type)`,
  );

  // Auth state is scoped by WhatsApp session. Preserve the existing central
  // session while allowing one independent Baileys identity per user.
  try {
    await pool.execute(
      "ALTER TABLE WhatsAppAuth ADD COLUMN session_id VARCHAR(191) NOT NULL DEFAULT 'central' AFTER id",
    );
  } catch (err) {
    /* already migrated */
  }
  try {
    await pool.execute("ALTER TABLE WhatsAppAuth DROP INDEX data_key");
  } catch (err) {
    /* already migrated */
  }
  try {
    await pool.execute(
      "ALTER TABLE WhatsAppAuth ADD UNIQUE KEY unique_session_key (session_id, data_key)",
    );
  } catch (err) {
    /* already migrated */
  }

  console.log("✅ Tablas verificadas/creadas correctamente");
};
// Verificar la conexión y terminar la inicialización antes de aceptar peticiones.
export const dbReady = pool
  .getConnection()
  .then(async (conn) => {
    conn.release();
    await tables();
    console.log("✅ MySQL conectado y tablas listas →", process.env.DB_NAME);
  })
  .catch((err) => {
    console.error("❌ Error al inicializar MySQL:", err.message);
    throw err;
  });

export default pool;

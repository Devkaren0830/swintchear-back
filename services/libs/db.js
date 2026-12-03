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
  timezone: "Z",
});

pool.on("connection", (connection) => {
  connection.query(
    "SET SESSION time_zone = ?",
    ["+00:00"],
    (error) => {
      if (error) {
        console.error(
          "❌ No se pudo configurar la conexión MySQL en UTC:",
          error.message,
        );
        connection.destroy();
      }
    },
  );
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
    block_reason VARCHAR(500) DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    name VARCHAR(255) DEFAULT NULL,
    profile_pic TEXT DEFAULT NULL,
    last_seen TIMESTAMP NULL DEFAULT NULL`,
  );

  // Contraseña de bloqueo de la app por cuenta (solo se guarda el hash bcrypt).
  await db.peticion(
    "CREATE_TABLE",
    "UserAppSecurity",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE`,
  );

  // Migraciones tolerantes de Users.
  const userMigrations = [
    "ALTER TABLE Users ADD COLUMN profile_pic TEXT DEFAULT NULL;",
    "ALTER TABLE Users ADD COLUMN block_reason VARCHAR(500) DEFAULT NULL;",
    // Método de autenticación de WhatsApp elegido por el usuario: 'code' | 'qr'
    "ALTER TABLE Users ADD COLUMN whatsapp_auth_mode ENUM('code','qr') DEFAULT NULL;",
    // Corregir teléfonos existentes sin prefijo + (E.164 con 10-15 dígitos)
    "UPDATE Users SET phone = CONCAT('+', phone) WHERE phone NOT LIKE '+%' AND phone REGEXP '^[0-9]{10,15}$';",
  ];
  let conn;
  for (const sql of userMigrations) {
    conn = null;
    try {
      conn = await pool.getConnection();
      await conn.query(sql);
    } catch (err) {
      if (err.code !== "ER_DUP_FIELDNAME") {
        throw err;
      }
    } finally {
      conn?.release();
    }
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
    whatsapp_message_id VARCHAR(100) DEFAULT NULL,
    whatsapp_delivery_status VARCHAR(20) NOT NULL DEFAULT 'not_required',
    whatsapp_delivery_error TEXT DEFAULT NULL,
    whatsapp_delivered_at TIMESTAMP NULL DEFAULT NULL,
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
    "ALTER TABLE Messages ADD COLUMN whatsapp_message_id VARCHAR(100) DEFAULT NULL;",
    "ALTER TABLE Messages ADD UNIQUE KEY unique_whatsapp_message (sender_phone, whatsapp_message_id);",
    "ALTER TABLE Messages ADD COLUMN whatsapp_delivery_status VARCHAR(20) NOT NULL DEFAULT 'not_required';",
    "ALTER TABLE Messages ADD COLUMN whatsapp_delivery_error TEXT DEFAULT NULL;",
    "ALTER TABLE Messages ADD COLUMN whatsapp_delivered_at TIMESTAMP NULL DEFAULT NULL;",
    "ALTER TABLE Messages ADD UNIQUE KEY unique_client_message (sender_phone, client_message_id);",
  ];
  for (const sql of messageMigrations) {
    conn = null;
    try {
      conn = await pool.getConnection();
      await conn.query(sql);
    } catch (error) {
      if (
        error.code !== "ER_DUP_FIELDNAME"
        && error.code !== "ER_DUP_KEYNAME"
      ) {
        throw error;
      }
    } finally {
      conn?.release();
    }
  }
  await pool.execute(
    `UPDATE Messages
     SET whatsapp_delivery_status = 'failed',
         whatsapp_delivery_error = 'El servidor se reinició durante el envío; revisa WhatsApp antes de reintentar.'
     WHERE whatsapp_delivery_status = 'sending'`,
  );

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
    time_zone VARCHAR(64) DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY unique_user_workspace (user_phone, workspace)`,
  );

  try {
    await pool.execute(
      "ALTER TABLE NotificationSettings ADD COLUMN time_zone VARCHAR(64) DEFAULT NULL",
    );
  } catch (error) {
    if (!error.message.includes("Duplicate column")) {
      console.error("Error al agregar time_zone a NotificationSettings:", error.message);
    }
  }
  try {
    await pool.execute(
      "ALTER TABLE NotificationSettings MODIFY COLUMN time_zone VARCHAR(64) DEFAULT NULL",
    );
  } catch (error) {
    console.error("Error al normalizar time_zone en NotificationSettings:", error.message);
  }

  await db.peticion(
    "CREATE_TABLE",
    "SupportTickets",
    `id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_phone VARCHAR(20) NOT NULL,
    status ENUM('open', 'closed') NOT NULL DEFAULT 'open',
    access_token_hash CHAR(64) NOT NULL,
    admin_read_message_id BIGINT NOT NULL DEFAULT 0,
    user_read_message_id BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_support_status_updated (status, updated_at),
    INDEX idx_support_phone (user_phone)`,
  );

  for (const sql of [
    "ALTER TABLE SupportTickets ADD COLUMN admin_read_message_id BIGINT NOT NULL DEFAULT 0",
    "ALTER TABLE SupportTickets ADD COLUMN user_read_message_id BIGINT NOT NULL DEFAULT 0",
  ]) {
    try {
      await pool.execute(sql);
    } catch (error) {
      if (error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }

  await db.peticion(
    "CREATE_TABLE",
    "SupportMessages",
    `id BIGINT AUTO_INCREMENT PRIMARY KEY,
    ticket_id BIGINT NOT NULL,
    sender ENUM('user', 'admin') NOT NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_support_ticket_created (ticket_id, created_at),
    FOREIGN KEY (ticket_id) REFERENCES SupportTickets(id) ON DELETE CASCADE`,
  );

  await db.peticion(
    "CREATE_TABLE",
    "PushTokens",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    token TEXT NOT NULL,
    platform VARCHAR(20) NOT NULL DEFAULT 'android',
    notification_style_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE`,
  );

  try {
    await pool.execute(
      "ALTER TABLE PushTokens ADD COLUMN notification_style_version INT NOT NULL DEFAULT 1",
    );
  } catch (error) {
    if (!error.message.includes("Duplicate column")) {
      console.error(
        "Error al agregar notification_style_version a PushTokens:",
        error.message,
      );
    }
  }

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

  await db.peticion(
    "CREATE_TABLE",
    "AdminPushTokens",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    admin_id INT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    token TEXT NOT NULL,
    platform VARCHAR(20) NOT NULL DEFAULT 'android',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_admin_push_tokens_admin (admin_id),
    FOREIGN KEY (admin_id) REFERENCES Admins(id) ON DELETE CASCADE`,
  );

  await db.peticion(
    "CREATE_TABLE",
    "AdminUserReports",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    reported_user_id INT NOT NULL,
    reported_by_admin_id INT NOT NULL,
    reason VARCHAR(500) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_admin_user_reports_reported_user (reported_user_id),
    FOREIGN KEY (reported_user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (reported_by_admin_id) REFERENCES Admins(id) ON DELETE CASCADE`,
  );

  await db.peticion(
    "CREATE_TABLE",
    "UserBlocks",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    blocker_user_id INT NOT NULL,
    blocked_user_id INT NOT NULL,
    reason VARCHAR(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY unique_user_block (blocker_user_id, blocked_user_id),
    INDEX idx_user_blocks_blocked_user (blocked_user_id),
    FOREIGN KEY (blocker_user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (blocked_user_id) REFERENCES Users(id) ON DELETE CASCADE`,
  );

  await db.peticion(
    "CREATE_TABLE",
    "UserReports",
    `id INT AUTO_INCREMENT PRIMARY KEY,
    reporter_user_id INT NOT NULL,
    reported_user_id INT NOT NULL,
    reason VARCHAR(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY unique_user_report (reporter_user_id, reported_user_id),
    INDEX idx_user_reports_reported_user (reported_user_id),
    FOREIGN KEY (reporter_user_id) REFERENCES Users(id) ON DELETE CASCADE,
    FOREIGN KEY (reported_user_id) REFERENCES Users(id) ON DELETE CASCADE`,
  );

  conn = await pool.getConnection();
  try {
    const adminUsername = process.env.ADMIN_USERNAME?.trim() || "admin";
    const adminPassword = process.env.ADMIN_PASSWORD;
    const [admins] = await conn.query(
      "SELECT COUNT(*) AS adminCount FROM Admins",
    );

    if (Number(admins[0].adminCount) > 0) {
      console.log("✅ Administrador existente verificado");
    } else if (!adminPassword) {
      console.warn(
        "⚠️ No se creó el administrador: define ADMIN_PASSWORD en el entorno",
      );
    } else {
      if (adminUsername.length > 50) {
        throw new Error("ADMIN_USERNAME no puede superar 50 caracteres");
      }

      const hashedPassword = await bcrypt.hash(adminPassword, SALT_ROUNDS);
      await conn.query(
        "INSERT IGNORE INTO Admins (username, password) VALUES (?, ?)",
        [adminUsername, hashedPassword],
      );
      const [createdAdmins] = await conn.query(
        "SELECT COUNT(*) AS adminCount FROM Admins",
      );
      if (Number(createdAdmins[0].adminCount) === 0) {
        throw new Error("No se pudo crear el administrador inicial");
      }
      console.log("✅ Administrador inicial creado desde la configuración");
    }
  } finally {
    conn.release();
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

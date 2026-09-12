import { initAuthCreds, makeCacheableSignalKeyStore, BufferJSON } from "@whiskeysockets/baileys";
import pino from "pino";
import pool from "./db.js";

const logger = pino({ level: "silent" });

async function readData(namespace, key) {
  const [rows] = await pool.execute(
    "SELECT data_value FROM WhatsAppAuth WHERE session_id = ? AND data_key = ?",
    [namespace, key]
  );
  if (!rows.length) return null;
  return JSON.parse(rows[0].data_value, BufferJSON.reviver);
}

async function writeData(namespace, key, data) {
  const jsonValue = JSON.stringify(data, BufferJSON.replacer);
  const dataType = key === "creds" ? "creds" : key.split("-")[0];
  await pool.execute(
    `INSERT INTO WhatsAppAuth (session_id, data_key, data_type, data_value)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE data_value = VALUES(data_value), updated_at = CURRENT_TIMESTAMP`,
    [namespace, key, dataType, jsonValue]
  );
}

async function removeData(namespace, key) {
  await pool.execute("DELETE FROM WhatsAppAuth WHERE session_id = ? AND data_key = ?", [namespace, key]);
}

async function clearAllData(namespace) {
  await pool.execute("DELETE FROM WhatsAppAuth WHERE session_id = ?", [namespace]);
}

export async function useMySQLAuthState(sessionId = "central") {
  const creds = (await readData(sessionId, "creds")) || initAuthCreds();

  const store = {
    get: async (type, ids) => {
      const data = {};
      await Promise.all(
        ids.map(async (id) => {
          const key = `${type}-${id}`;
          const value = await readData(sessionId, key);
          data[id] = value;
        })
      );
      return data;
    },
    set: async (data) => {
      const tasks = [];
      for (const category in data) {
        for (const id in data[category]) {
          const key = `${category}-${id}`;
          const value = data[category][id];
          if (value) {
            tasks.push(writeData(sessionId, key, value));
          } else {
            tasks.push(removeData(sessionId, key));
          }
        }
      }
      await Promise.all(tasks);
    },
  };

  const keys = makeCacheableSignalKeyStore(store, logger);

  return {
    state: { creds, keys },
    saveCreds: () => writeData(sessionId, "creds", creds),
    clearAuth: () => clearAllData(sessionId),
  };
}

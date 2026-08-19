import { initAuthCreds, makeCacheableSignalKeyStore, BufferJSON } from "@whiskeysockets/baileys";
import pino from "pino";
import pool from "./db.js";

const logger = pino({ level: "silent" });

async function readData(key) {
  const [rows] = await pool.execute(
    "SELECT data_value FROM WhatsAppAuth WHERE data_key = ?",
    [key]
  );
  if (!rows.length) return null;
  return JSON.parse(rows[0].data_value, BufferJSON.reviver);
}

async function writeData(key, data) {
  const jsonValue = JSON.stringify(data, BufferJSON.replacer);
  const dataType = key === "creds" ? "creds" : key.split("-")[0];
  await pool.execute(
    `INSERT INTO WhatsAppAuth (data_key, data_type, data_value)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE data_value = VALUES(data_value), updated_at = CURRENT_TIMESTAMP`,
    [key, dataType, jsonValue]
  );
}

async function removeData(key) {
  await pool.execute("DELETE FROM WhatsAppAuth WHERE data_key = ?", [key]);
}

async function clearAllData() {
  await pool.execute("DELETE FROM WhatsAppAuth");
}

export async function useMySQLAuthState() {
  const creds = (await readData("creds")) || initAuthCreds();

  const store = {
    get: async (type, ids) => {
      const data = {};
      await Promise.all(
        ids.map(async (id) => {
          const key = `${type}-${id}`;
          const value = await readData(key);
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
            tasks.push(writeData(key, value));
          } else {
            tasks.push(removeData(key));
          }
        }
      }
      await Promise.all(tasks);
    },
  };

  const keys = makeCacheableSignalKeyStore(store, logger);

  return {
    state: { creds, keys },
    saveCreds: () => writeData("creds", creds),
    clearAuth: clearAllData,
  };
}

export async function findWhatsAppMessageByProviderId(pool, senderPhone, messageId) {
  if (!senderPhone || !messageId) return null;

  const [rows] = await pool.execute(
    `SELECT id FROM Messages
     WHERE sender_phone = ? AND whatsapp_message_id = ?
     LIMIT 1`,
    [senderPhone, messageId],
  );
  return rows[0] || null;
}

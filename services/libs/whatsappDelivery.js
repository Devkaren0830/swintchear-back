export function sendAndWaitForMessageAck(sock, jid, message, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let messageId = null;
    let pendingResult;
    let latestStatus = null;
    let timer;
    const statusesBeforeSendResolved = new Map();

    const cleanup = () => {
      clearTimeout(timer);
      sock.ev.off("messages.update", onMessageUpdate);
    };

    const finish = (status) => {
      cleanup();
      resolve({ result: pendingResult, status });
    };

    const onMessageUpdate = (updates) => {
      for (const { key, update } of updates) {
        if (key?.id && update.status !== undefined) {
          if (key.id === messageId) {
            latestStatus = update.status;
          } else if (!messageId) {
            statusesBeforeSendResolved.set(key.id, update.status);
          }
        }
      }

      if (messageId && (latestStatus === 0 || latestStatus >= 3)) {
        finish(latestStatus);
      }
    };

    sock.ev.on("messages.update", onMessageUpdate);
    timer = setTimeout(() => finish(latestStatus), timeoutMs);

    Promise.resolve(sock.sendMessage(jid, { text: message })).then(
      (result) => {
        pendingResult = result;
        messageId = result.key.id;
        if (statusesBeforeSendResolved.has(messageId)) {
          latestStatus = statusesBeforeSendResolved.get(messageId);
          statusesBeforeSendResolved.delete(messageId);
        }

        if (latestStatus === 0 || latestStatus >= 3) {
          finish(latestStatus);
        }
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

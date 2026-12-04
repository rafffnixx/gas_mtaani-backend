// 📁 backend/src/services/pushService.js
const { pool } = require('../config/database');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPT_URL = 'https://exp.host/--/api/v2/push/getReceipts';

async function sendPushToUser(userId, { title, body, data = {} }) {
  console.log(`[pushService] Called for user ${userId}, type=${data.type}`);

  if (!userId || !title || !body) {
    console.warn(
      `[pushService] Missing required fields: userId=${userId}, title=${!!title}, body=${!!body}`
    );
    return null;
  }

  try {
    const { rows } = await pool.query(
      `SELECT expo_push_token FROM users WHERE id = $1`,
      [userId]
    );
    const token = rows[0]?.expo_push_token;

    if (!token) {
      console.warn(`[pushService] No token for user ${userId}`);
      return null;
    }

    console.log(`[pushService] Token found: ${token.substring(0, 45)}...`);

    const isCall = data.type === 'incoming_call';

    const message = {
      to: token,
      sound: 'default',
      title,
      body,
      data,
      priority: isCall ? 'max' : 'high',
      channelId: isCall ? 'incoming-call' : 'default',
      ...(isCall && {
        categoryId: 'incoming_call',
        ttl: 60,
        android: {
          priority: 'max',
          channelId: 'incoming-call',
          sound: 'default',
          sticky: true,
          autoCancel: false,
          vibrationPattern: [0, 500, 500, 500, 500, 500, 500, 500, 500],
          importance: 'max',
          lightSettings: {
            color: '#FF0000',
            patternOnDurationMillis: 1000,
            patternOffDurationMillis: 1000,
          },
          actions: [
            {
              title: 'Accept',
              action: 'ACCEPT_CALL',
              icon: 'ic_stat_answer',
              foreground: true,
            },
            {
              title: 'Decline',
              action: 'DECLINE_CALL',
              icon: 'ic_stat_decline',
              foreground: false,
            },
          ],
        },
        ios: {
          sound: 'default',
          _displayInForeground: true,
        },
      }),
    };

    console.log(`[pushService] Sending to Expo: ${JSON.stringify(message)}`);

    const res = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify([message]),
    });

    console.log(`[pushService] Expo response status: ${res.status}`);

    const result = await res.json().catch((e) => {
      console.error(`[pushService] Failed to parse Expo response:`, e.message);
      return null;
    });

    console.log(`[pushService] Expo response: ${JSON.stringify(result)}`);

    const ticket = result?.data?.[0];

    if (ticket?.id) {
      console.log(`📬 Push ticket received: ${ticket.id} for user ${userId}`);
    } else {
      console.warn(`[pushService] No ticket ID returned for user ${userId}`);
    }

    if (ticket?.status === 'error') {
      const errCode = ticket?.details?.error;
      if (errCode === 'DeviceNotRegistered') {
        await pool.query(
          `UPDATE users SET expo_push_token = NULL WHERE id = $1`,
          [userId]
        );
        console.log(`🧹 Cleared dead push token for user ${userId}`);
      } else {
        console.warn('Expo push error:', ticket);
      }
    }

    return result;
  } catch (e) {
    console.error('sendPushToUser failed:', e.message);
    return null;
  }
}

async function checkPushReceipt(ticketId) {
  try {
    const res = await fetch(EXPO_RECEIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ids: [ticketId] }),
    });
    const data = await res.json();
    return data?.data?.[ticketId] || null;
  } catch (e) {
    console.error('checkPushReceipt failed:', e.message);
    return null;
  }
}

module.exports = { sendPushToUser, checkPushReceipt };
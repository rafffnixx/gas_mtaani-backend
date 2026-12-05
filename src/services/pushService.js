// 📁 backend/src/services/pushService.js
const { pool } = require('../config/database');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPT_URL = 'https://exp.host/--/api/v2/push/getReceipts';

const CALL_CHANNEL_ID = 'incoming-call';
const DEFAULT_CHANNEL_ID = 'default';

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

async function getPushToken(userId) {
  const { rows } = await pool.query(
    `SELECT expo_push_token FROM users WHERE id = $1`,
    [userId]
  );
  return rows[0]?.expo_push_token || null;
}

async function clearDeadToken(userId) {
  await pool.query(
    `UPDATE users SET expo_push_token = NULL WHERE id = $1`,
    [userId]
  );
  console.log(`🧹 Cleared dead push token for user ${userId}`);
}

/**
 * Send one message to Expo and return the result.
 * Clears the stored token if Expo reports DeviceNotRegistered.
 */
async function postToExpo(userId, message) {
  const res = await fetch(EXPO_PUSH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify([message]),
  });

  console.log(`[pushService] Expo response status: ${res.status}`);

  const result = await res.json().catch((e) => {
    console.error('[pushService] Failed to parse Expo response:', e.message);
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
    if (ticket?.details?.error === 'DeviceNotRegistered') {
      await clearDeadToken(userId);
    } else {
      console.warn('[pushService] Expo push error:', ticket);
    }
  }

  return result;
}

/**
 * Expo delivers data values to Android as strings, so convert everything
 * up front to avoid surprises on the device.
 */
function toStringMap(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    out[key] = value === null || value === undefined ? '' : String(value);
  }
  return out;
}

// ------------------------------------------------------------------
// Busy check
// ------------------------------------------------------------------

/**
 * True if the user is in a call that is still live.
 * Time windows stop a crashed call from blocking the user indefinitely:
 *   - unanswered support rings count for 2 minutes
 *   - answered or in-progress calls count for 2 hours
 */
async function isUserBusy(userId) {
  if (!userId) return false;

  const { rows } = await pool.query(
    `
    SELECT 1 FROM call_logs
    WHERE status IN ('initiated', 'answered')
      AND (caller_id = $1 OR callee_id = $1)
      AND created_at > now() - interval '2 hours'
    UNION ALL
    SELECT 1 FROM support_calls
    WHERE (
      (status = 'ringing'  AND created_at > now() - interval '2 minutes')
      OR
      (status = 'answered' AND created_at > now() - interval '2 hours')
    )
    AND (caller_id = $1 OR admin_id = $1 OR target_user_id = $1)
    LIMIT 1
    `,
    [userId]
  );

  return rows.length > 0;
}

// ------------------------------------------------------------------
// Normal notifications (visible title and body)
// ------------------------------------------------------------------

/**
 * Send a visible notification. Do NOT use this for incoming calls;
 * use sendCallPush instead.
 */
async function sendPushToUser(userId, { title, body, data = {} }) {
  console.log(`[pushService] Called for user ${userId}, type=${data.type}`);

  if (data.type === 'incoming_call') {
    console.warn(
      '[pushService] incoming_call must use sendCallPush, not sendPushToUser'
    );
    return null;
  }

  if (!userId || !title || !body) {
    console.warn(
      `[pushService] Missing required fields: userId=${userId}, title=${!!title}, body=${!!body}`
    );
    return null;
  }

  try {
    const token = await getPushToken(userId);

    if (!token) {
      console.warn(`[pushService] No token for user ${userId}`);
      return null;
    }

    console.log(`[pushService] Token found: ${token.substring(0, 45)}...`);

    const message = {
      to: token,
      sound: 'default',
      title,
      body,
      data,
      priority: 'default',
      channelId: DEFAULT_CHANNEL_ID,
    };

    console.log(`[pushService] Sending to Expo: ${JSON.stringify(message)}`);

    return await postToExpo(userId, message);
  } catch (e) {
    console.error('[pushService] sendPushToUser failed:', e.message);
    return null;
  }
}

// ------------------------------------------------------------------
// Incoming calls (data only, so the app's background handler runs
// and can call RNCallKeep.displayIncomingCall)
// ------------------------------------------------------------------

/**
 * @param {string} userId        Recipient user id
 * @param {object} call
 * @param {'support'|'order'} call.callType
 * @param {string} call.callId   support_calls.id or call_logs.id, matching callType
 * @param {string} call.channelName
 * @param {string} [call.orderId]
 * @param {string} [call.callerName]
 */
async function sendCallPush(
  userId,
  { callType, callId, channelName, orderId = null, callerName = null }
) {
  if (!userId || !callType || !callId || !channelName) {
    console.warn(
      `[pushService] sendCallPush missing fields: userId=${userId}, callType=${callType}, callId=${callId}, channelName=${channelName}`
    );
    return null;
  }

  if (callType !== 'support' && callType !== 'order') {
    console.warn(`[pushService] Unknown callType: ${callType}`);
    return null;
  }

  try {
    const token = await getPushToken(userId);

    if (!token) {
      console.warn(`[pushService] No token for call push, user ${userId}`);
      return null;
    }

    // No title, body, or sound. Android passes this to the app's
    // background handler instead of showing a plain notification.
    const message = {
      to: token,
      priority: 'high',
      ttl: 60,
      channelId: CALL_CHANNEL_ID,
      data: toStringMap({
        type: 'incoming_call',
        callType,
        callId,
        orderId: orderId || '',
        channelName,
        callerName: callerName || 'Gas Mtaani',
      }),
    };

    console.log(
      `[pushService] Call push to ${userId}: ${JSON.stringify(message.data)}`
    );

    return await postToExpo(userId, message);
  } catch (e) {
    console.error('[pushService] sendCallPush failed:', e.message);
    return null;
  }
}

// ------------------------------------------------------------------
// Delivery receipts
// ------------------------------------------------------------------

/**
 * Check whether Expo delivered a push to the device.
 * Call this a little after sending. A receipt means the device accepted it.
 */
async function checkPushReceipt(ticketId) {
  try {
    const res = await fetch(EXPO_RECEIPT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ ids: [ticketId] }),
    });
    const data = await res.json();
    const receipt = data?.data?.[ticketId] || null;

    if (receipt?.status === 'error') {
      console.warn(`[pushService] Receipt error for ${ticketId}:`, receipt);
    }

    return receipt;
  } catch (e) {
    console.error('[pushService] checkPushReceipt failed:', e.message);
    return null;
  }
}

module.exports = {
  sendPushToUser,
  sendCallPush,
  checkPushReceipt,
  isUserBusy,
};
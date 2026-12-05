// 📁 backend/src/routes/agora.routes.js
const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { authenticate } = require('../middleware/auth.middleware');
const {
  generateToken,
  orderChannelName,
  supportChannelName,
  APP_ID,
} = require('../services/agoraService');
const {
  sendCallPush,
  isUserBusy,
  checkPushReceipt,
} = require('../services/pushService');

const ACTIVE_ORDER_STATUSES = ['assigned', 'accepted', 'out_for_delivery', 'delivered'];

// GET APP ID
router.get('/app-id', (req, res) => {
  if (!APP_ID) return res.status(500).json({ error: 'Agora not configured' });
  res.json({ app_id: APP_ID });
});

// =====================================================
// ORDER CALLS (Customer <-> Agent)
// =====================================================
router.post('/order-call/token', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { order_id } = req.body || {};

    if (!order_id) return res.status(400).json({ error: 'order_id is required' });

    const orderRes = await pool.query(
      `SELECT id, customer_id, agent_id, order_number, status
       FROM orders WHERE id = $1`,
      [order_id]
    );

    if (orderRes.rows.length === 0) return res.status(404).json({ error: 'Order not found' });
    const order = orderRes.rows[0];

    if (!ACTIVE_ORDER_STATUSES.includes(order.status)) {
      return res.status(403).json({ error: 'You can only call while the order is active.' });
    }

    const isCustomer = order.customer_id === userId;
    const isAgent = order.agent_id === userId;
    if (!isCustomer && !isAgent) {
      return res.status(403).json({ error: 'You are not a party to this order' });
    }

    const calleeId = isCustomer ? order.agent_id : order.customer_id;
    if (!calleeId) {
      return res.status(409).json({ error: 'No partner has been assigned to this order yet.' });
    }

    await pool.query(
      `UPDATE call_logs SET status = 'ended', ended_at = NOW()
       WHERE status IN ('initiated', 'answered') AND created_at < NOW() - INTERVAL '1 minute'`
    );

    const existingCallRes = await pool.query(
      `SELECT id FROM call_logs
       WHERE order_id = $1
         AND (caller_id = $2 OR callee_id = $2 OR caller_id = $3 OR callee_id = $3)
         AND status IN ('initiated', 'answered')
       ORDER BY created_at DESC
       LIMIT 1`,
      [order_id, userId, calleeId]
    );

    let callLogId;
    let alreadyInCall = false;

    if (existingCallRes.rows.length > 0) {
      callLogId = existingCallRes.rows[0].id;
      alreadyInCall = true;
    } else {
      const logRes = await pool.query(
        `INSERT INTO call_logs (caller_id, callee_id, order_id, status)
         VALUES ($1, $2, $3, 'initiated') RETURNING id`,
        [userId, calleeId, order_id]
      );
      callLogId = logRes.rows[0].id;
    }

    let isCalleeOnline = false;
    let statusText = 'Calling...';
    const calleeRes = await pool.query(
      `SELECT is_online FROM agents WHERE id = $1`,
      [calleeId]
    );
    if (calleeRes.rows.length > 0) {
      isCalleeOnline = calleeRes.rows[0].is_online;
      statusText = isCalleeOnline ? 'Ringing...' : 'Calling...';
    }

    const channelName = orderChannelName(order_id);
    const uid = Math.floor(Math.random() * 1000000) + 1000;
    const token = generateToken(channelName, uid, 3600);

    res.json({
      success: true,
      token,
      app_id: APP_ID,
      channel_name: channelName,
      uid,
      expires_in: 3600,
      order_number: order.order_number,
      status_text: statusText,
      is_callee_online: isCalleeOnline,
      call_log_id: callLogId,
      already_in_call: alreadyInCall,
    });
  } catch (error) {
    console.error('Order call token error:', error);
    res.status(500).json({ error: 'Failed to generate call token' });
  }
});

router.post('/order-call/:orderId/ring', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { orderId } = req.params;

    const orderRes = await pool.query(
      `SELECT o.id, o.customer_id, o.agent_id, o.order_number, o.status,
              cu.full_name AS customer_name, au.business_name AS agent_name
       FROM orders o
       LEFT JOIN users cu ON cu.id = o.customer_id
       LEFT JOIN agents au ON au.id = o.agent_id
       WHERE o.id = $1`,
      [orderId]
    );

    if (orderRes.rows.length === 0) return res.status(404).json({ error: 'Order not found' });
    const order = orderRes.rows[0];

    const isCustomer = order.customer_id === userId;
    const isAgent = order.agent_id === userId;
    if (!isCustomer && !isAgent) {
      return res.status(403).json({ error: 'You are not a party to this order' });
    }

    if (!ACTIVE_ORDER_STATUSES.includes(order.status)) {
      return res.status(403).json({ error: 'You can only call while the order is active.' });
    }

    const calleeId = isCustomer ? order.agent_id : order.customer_id;
    if (!calleeId) return res.status(400).json({ error: 'Order has no counterparty yet' });

    await pool.query(
      `UPDATE call_logs SET status = 'ended', ended_at = NOW()
       WHERE status IN ('initiated', 'answered') AND created_at < NOW() - INTERVAL '1 minute'`
    );

    const existingCall = await pool.query(
      `SELECT id FROM call_logs
       WHERE order_id = $1
         AND caller_id = $2
         AND callee_id = $3
         AND status IN ('initiated', 'answered')
       ORDER BY created_at DESC
       LIMIT 1`,
      [orderId, userId, calleeId]
    );

    let callLogId;
    if (existingCall.rows.length > 0) {
      callLogId = existingCall.rows[0].id;
    } else {
      const logRes = await pool.query(
        `INSERT INTO call_logs (caller_id, callee_id, order_id, status)
         VALUES ($1, $2, $3, 'initiated') RETURNING id`,
        [userId, calleeId, orderId]
      );
      callLogId = logRes.rows[0].id;
    }

    const callerName = (isCustomer ? order.customer_name : order.agent_name) || 'Gas Mtaani';

    const result = await sendCallPush(calleeId, {
      callType: 'order',
      callId: callLogId,
      channelName: orderChannelName(orderId),
      orderId,
      callerName,
    });

    const ticket = result?.data?.[0];

    res.json({
      success: true,
      call_log_id: callLogId,
      push_sent: ticket?.status === 'ok',
      reason: ticket?.message || null,
    });
  } catch (error) {
    console.error('Ring order error:', error);
    res.status(500).json({ error: 'Failed to ring counterparty' });
  }
});

router.post('/calls/:logId/resume', authenticate, async (req, res) => {
  try {
    const { logId } = req.params;
    const userId = req.user.id;

    const logRes = await pool.query(
      `SELECT id, order_id, caller_id, callee_id, status
       FROM call_logs WHERE id = $1`,
      [logId]
    );
    if (logRes.rows.length === 0) return res.status(404).json({ error: 'Call not found' });

    const log = logRes.rows[0];
    if (log.callee_id !== userId && log.caller_id !== userId) {
      return res.status(403).json({ error: 'Not a party to this call' });
    }
    if (log.status !== 'initiated' && log.status !== 'answered') {
      return res.status(409).json({ error: `Call is already ${log.status}` });
    }

    if (log.status === 'initiated') {
      await pool.query(
        `UPDATE call_logs SET status = 'answered', answered_at = NOW() WHERE id = $1`,
        [logId]
      );
    }

    const channelName = orderChannelName(log.order_id);
    const uid = Math.floor(Math.random() * 1000000) + 1000;
    const token = generateToken(channelName, uid, 3600);

    res.json({
      app_id: APP_ID,
      token,
      channel_name: channelName,
      uid,
      call_log_id: log.id,
      order_id: log.order_id,
    });
  } catch (error) {
    console.error('Resume call error:', error);
    res.status(500).json({ error: 'Failed to resume call' });
  }
});

router.post('/call/:logId/end', authenticate, async (req, res) => {
  try {
    const { logId } = req.params;
    const { duration_seconds } = req.body || {};

    await pool.query(
      `UPDATE call_logs
       SET status = 'ended', duration_seconds = $1, ended_at = NOW()
       WHERE id = $2 AND status IN ('initiated', 'answered')`,
      [duration_seconds || 0, logId]
    );
    res.json({ success: true });
  } catch (error) {
    console.error('End call error:', error);
    res.status(500).json({ error: 'Failed to end call' });
  }
});

// =====================================================
// SUPPORT CALLS (Customer/Agent -> Admin Web)
// =====================================================
router.post('/support-call/token', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const userType = req.user.user_type;

    if (!['customer', 'agent'].includes(userType)) {
      return res.status(403).json({ error: 'Only customers and agents can request support calls' });
    }

    const insertRes = await pool.query(
      `INSERT INTO support_calls (caller_id, caller_type, status, channel_name)
       VALUES ($1, $2, 'ringing', 'pending')
       RETURNING id`,
      [userId, userType]
    );

    const callId = insertRes.rows[0].id;
    const channelName = supportChannelName(callId);
    const uid = Math.floor(Math.random() * 1000000) + 1000;
    const token = generateToken(channelName, uid, 3600);

    await pool.query(
      `UPDATE support_calls SET channel_name = $1 WHERE id = $2`,
      [channelName, callId]
    );

    if (global.io) {
      global.io.to('admins').emit('incoming_call', {
        callId,
        callerName: req.user.full_name || 'User',
        callerType: userType,
      });
    }

    res.json({
      success: true,
      token,
      app_id: APP_ID,
      channel_name: channelName,
      uid,
      expires_in: 3600,
      call_id: callId,
    });
  } catch (error) {
    console.error('Support call token error:', error);
    res.status(500).json({ error: 'Failed to create support call' });
  }
});

router.get('/support-calls/pending', authenticate, async (req, res) => {
  try {
    if (req.user.user_type !== 'admin') return res.status(403).json({ error: 'Admin only' });

    const result = await pool.query(
      `SELECT sc.id, sc.caller_id, sc.caller_type, sc.channel_name,
              sc.created_at, u.full_name AS caller_name, u.phone_number AS caller_phone
       FROM support_calls sc
       LEFT JOIN users u ON u.id = sc.caller_id
       WHERE sc.status = 'ringing'
       ORDER BY sc.created_at ASC`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch pending calls' });
  }
});

router.post('/support-calls/:callId/answer', authenticate, async (req, res) => {
  try {
    if (req.user.user_type !== 'admin') return res.status(403).json({ error: 'Admin only' });

    const { callId } = req.params;
    const adminId = req.user.id;

    const callRes = await pool.query(
      `SELECT id, channel_name, status, target_user_id FROM support_calls WHERE id = $1`,
      [callId]
    );

    if (callRes.rows.length === 0) return res.status(404).json({ error: 'Support call not found' });

    const call = callRes.rows[0];
    if (call.status !== 'ringing') {
      return res.status(400).json({ error: `Call is already ${call.status}` });
    }

    console.log(`✅ USER ACCEPTED CALL ${callId} (Admin: ${adminId}, User: ${call.target_user_id})`);

    const uid = Math.floor(Math.random() * 1000000) + 1000;
    const token = generateToken(call.channel_name, uid, 3600);

    await pool.query(
      `UPDATE support_calls SET status = 'answered', admin_id = $1, answered_at = NOW() WHERE id = $2`,
      [adminId, callId]
    );

    const adminRes = await pool.query(`SELECT full_name FROM users WHERE id = $1`, [adminId]);
    const adminName = adminRes.rows[0]?.full_name || 'Another Admin';

    if (global.io) {
      global.io.to('admins').emit('call_answered_by_other', {
        callId,
        adminName,
      });
    }

    res.json({
      success: true,
      token,
      app_id: APP_ID,
      channel_name: call.channel_name,
      uid,
      expires_in: 3600,
    });
  } catch (error) {
    console.error('Answer support call error:', error);
    res.status(500).json({ error: 'Failed to answer support call' });
  }
});

// Customer or agent accepts an admin support call.
// The admin-only /answer route above is for admins answering inbound calls.
router.post('/support-calls/:callId/accept', authenticate, async (req, res) => {
  try {
    const { callId } = req.params;
    const userId = req.user.id;

    const { rows } = await pool.query(
      `SELECT id, channel_name, status, target_user_id
       FROM support_calls WHERE id = $1`,
      [callId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Call not found' });

    const call = rows[0];
    if (call.target_user_id !== userId) {
      return res.status(403).json({ error: 'This call is not for you' });
    }
    if (!['ringing', 'answered'].includes(call.status)) {
      return res.status(409).json({ error: `Call is already ${call.status}` });
    }

    if (call.status === 'ringing') {
      await pool.query(
        `UPDATE support_calls SET status = 'answered', answered_at = NOW() WHERE id = $1`,
        [callId]
      );
    }

    const uid = Math.floor(Math.random() * 1000000) + 1000;
    const token = generateToken(call.channel_name, uid, 3600);

    res.json({
      success: true,
      token,
      app_id: APP_ID,
      channel_name: call.channel_name,
      uid,
      expires_in: 3600,
    });
  } catch (error) {
    console.error('Accept support call error:', error);
    res.status(500).json({ error: 'Failed to accept call' });
  }
});

router.get('/support-calls/:callId/channel-status', authenticate, async (req, res) => {
  try {
    if (req.user.user_type !== 'admin') return res.status(403).json({ error: 'Admin only' });

    const { callId } = req.params;

    const result = await pool.query(
      `SELECT status, target_user_id FROM support_calls WHERE id = $1`,
      [callId]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Call not found' });

    const { status, target_user_id } = result.rows[0];

    res.json({
      success: true,
      call_id: callId,
      status,
      target_user_id,
      user_joined: status === 'answered',
    });
  } catch (err) {
    console.error('Channel status error:', err);
    res.status(500).json({ error: 'Failed to check channel status' });
  }
});

// Used by the mobile app's decline/hang-up path for support calls.
router.post('/support-calls/:callId/end', authenticate, async (req, res) => {
  try {
    const { callId } = req.params;

    await pool.query(
      `UPDATE support_calls
       SET status = CASE WHEN status = 'ringing' THEN 'missed' ELSE 'ended' END,
           ended_at = NOW()
       WHERE id = $1 AND status IN ('ringing', 'answered')`,
      [callId]
    );

    if (global.io) {
      global.io.to('admins').emit('call_ended', { callId });
    }

    res.json({ success: true });
  } catch (error) {
    console.error('End support call error:', error);
    res.status(500).json({ error: 'Failed to end call' });
  }
});

// Calls ringing for this user in the last 60 seconds.
// The app polls this while it's open, since foreground pushes are unreliable.
router.get('/incoming-call', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { rows } = await pool.query(
      `SELECT sc.id, 'support'::text AS call_type, NULL::uuid AS order_id,
              sc.channel_name, 'Gas Mtaani Support'::text AS caller_name
       FROM support_calls sc
       WHERE sc.target_user_id = $1
         AND sc.status = 'ringing'
         AND sc.created_at > now() - interval '60 seconds'
       UNION ALL
       SELECT cl.id, 'order'::text, cl.order_id,
              'order:' || cl.order_id::text, COALESCE(u.full_name, 'Gas Mtaani')
       FROM call_logs cl
       LEFT JOIN users u ON u.id = cl.caller_id
       WHERE cl.callee_id = $1
         AND cl.status = 'initiated'
         AND cl.created_at > now() - interval '60 seconds'
       LIMIT 1`,
      [userId]
    );

    if (rows.length === 0) return res.json({ call: null });

    const c = rows[0];
    res.json({
      call: {
        callId: c.id,
        callType: c.call_type,
        orderId: c.order_id || '',
        channelName: c.channel_name,
        callerName: c.caller_name,
      },
    });
  } catch (error) {
    console.error('Incoming call check error:', error);
    res.status(500).json({ error: 'Failed to check incoming calls' });
  }
});

// =====================================================
// ADMIN PROACTIVE CALL (Admin -> Customer/Agent)
// =====================================================
router.post('/admin-call/ring', authenticate, async (req, res) => {
  console.log('🚨 ADMIN CALL RING ENDPOINT HIT:', req.body);

  try {
    if (req.user.user_type !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin only' });
    }

    const targetUserId = req.body?.target_user_id;
    const adminId = req.user.id;

    if (!targetUserId) {
      return res.status(400).json({ success: false, error: 'target_user_id is required' });
    }

    const userRes = await pool.query(
      `SELECT expo_push_token, full_name FROM users WHERE id = $1`,
      [targetUserId]
    );
    const targetUser = userRes.rows[0];

    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    if (!targetUser.expo_push_token) {
      return res.status(400).json({
        success: false,
        error: `${targetUser.full_name} is not registered on a physical device (missing push token). They cannot receive calls.`,
      });
    }

    if (await isUserBusy(targetUserId)) {
      return res.status(409).json({
        success: false,
        error: `${targetUser.full_name} is already on another call.`,
      });
    }

    const insertRes = await pool.query(
      `INSERT INTO support_calls
         (caller_id, admin_id, caller_type, target_user_id, status, channel_name, push_status)
       VALUES ($1, $1, 'admin', $2, 'ringing', 'pending', 'pending')
       RETURNING id`,
      [adminId, targetUserId]
    );

    const callId = insertRes.rows[0].id;
    const channelName = supportChannelName(callId);

    await pool.query(
      `UPDATE support_calls SET channel_name = $1 WHERE id = $2`,
      [channelName, callId]
    );

    const adminUid = Math.floor(Math.random() * 1000000) + 1000;
    const adminToken = generateToken(channelName, adminUid, 3600);

    const pushResult = await sendCallPush(targetUserId, {
      callType: 'support',
      callId,
      channelName,
      callerName: 'Gas Mtaani Support',
    });

    const ticket = pushResult?.data?.[0];
    const ticketId = ticket?.id || null;

    if (!ticketId) {
      await pool.query(
        `UPDATE support_calls
         SET status = 'missed', push_status = 'failed', ended_at = NOW()
         WHERE id = $1`,
        [callId]
      );
      return res.status(502).json({
        success: false,
        error: `Could not reach ${targetUser.full_name}. Make sure the app is installed and notifications are enabled.`,
      });
    }

    await pool.query(
      `UPDATE support_calls
       SET expo_ticket_id = $1, push_status = 'delivered'
       WHERE id = $2`,
      [ticketId, callId]
    );

    res.json({
      success: true,
      message: 'Ringing user...',
      call_id: callId,
      app_id: APP_ID,
      channel_name: channelName,
      token: adminToken,
      uid: adminUid,
    });
  } catch (error) {
    console.error('Admin ring error:', error);
    res.status(500).json({ success: false, error: 'Failed to ring user' });
  }
});

router.get('/support-calls/:callId/push-status', authenticate, async (req, res) => {
  try {
    if (req.user.user_type !== 'admin') return res.status(403).json({ error: 'Admin only' });

    const { callId } = req.params;
    const result = await pool.query(
      `SELECT expo_ticket_id, status, target_user_id FROM support_calls WHERE id = $1`,
      [callId]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Call not found' });

    const { expo_ticket_id, status, target_user_id } = result.rows[0];

    if (!expo_ticket_id) {
      return res.json({
        success: true,
        push_status: 'no_ticket',
        message: 'Push was not sent (no ticket ID)',
      });
    }

    const receipt = await checkPushReceipt(expo_ticket_id);

    let pushStatus = 'pending';
    let errorMessage = null;

    if (receipt?.status === 'ok') {
      pushStatus = 'delivered';
    } else if (receipt?.status === 'error') {
      pushStatus = 'failed';
      errorMessage = receipt.details?.error || 'Unknown error';
      console.error(`Push failed for user ${target_user_id}: ${errorMessage}`);
    }

    res.json({
      success: true,
      call_id: callId,
      ticket_id: expo_ticket_id,
      push_status: pushStatus,
      error: errorMessage,
      user_joined: status === 'answered',
    });
  } catch (err) {
    console.error('Push status check error:', err);
    res.status(500).json({ error: 'Failed to check push status' });
  }
});

// =====================================================
// CALL HISTORY
// =====================================================
router.get('/history', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const result = await pool.query(
      `SELECT c.*, o.order_number,
              u1.full_name AS caller_name, u2.full_name AS callee_name
       FROM call_logs c
       LEFT JOIN orders o ON c.order_id = o.id
       LEFT JOIN users u1 ON c.caller_id = u1.id
       LEFT JOIN users u2 ON c.callee_id = u2.id
       WHERE c.caller_id = $1 OR c.callee_id = $1
       ORDER BY c.created_at DESC
       LIMIT 50`,
      [userId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Call history error:', error);
    res.status(500).json({ error: 'Failed to fetch call history' });
  }
});

module.exports = router;
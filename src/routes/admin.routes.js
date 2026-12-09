// 📁 backend/src/routes/admin.routes.js

const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { authenticate, isAdmin } = require('../middleware/auth.middleware');
const walletService = require('../services/walletService');
const { generateToken, APP_ID } = require('../services/agoraService');
const {
  processFirstOrderCommission,
  processFirstAgentCommission,
} = require('../services/marketerCommission');

// Apply JWT + admin role check to every route in this file
router.use(authenticate);
router.use(isAdmin);

// ============================================
// DASHBOARD STATS
// ============================================
router.get('/dashboard', async (req, res) => {
    try {
        const stats = await pool.query(`
            SELECT 
                (SELECT COUNT(*) FROM users WHERE user_type = 'customer') as total_customers,
                (SELECT COUNT(*) FROM agents WHERE is_approved = true) as total_agents,
                (SELECT COUNT(*) FROM agents WHERE is_approved = false) as pending_agents,
                (SELECT COUNT(*) FROM orders) as total_orders,
                (SELECT COUNT(*) FROM orders WHERE DATE(created_at) = CURRENT_DATE) as today_orders,
                (SELECT COALESCE(SUM(total_amount), 0) FROM orders) as total_revenue,
                (SELECT COALESCE(SUM(total_amount), 0) FROM orders WHERE DATE(created_at) = CURRENT_DATE) as today_revenue
        `);
        res.json(stats.rows[0] || {});
    } catch (error) {
        console.error('Dashboard stats error:', error);
        res.status(500).json({ error: 'Failed to fetch stats' });
    }
});

// ============================================
// LIVE DASHBOARD
// ============================================
router.get('/live/stats', isAdmin, async (req, res) => {
    try {
        const onlineAgents = await pool.query(
            'SELECT COUNT(*) FROM agents WHERE is_online = true AND is_approved = true'
        );
        
        const activeUsers = await pool.query(
            "SELECT COUNT(*) FROM users WHERE last_login >= CURRENT_DATE"
        );
        
        const pendingOrders = await pool.query(
            "SELECT COUNT(*) FROM orders WHERE status IN ('pending', 'assigned')"
        );
        
        const todayOrders = await pool.query(
            "SELECT COUNT(*) FROM orders WHERE DATE(created_at) = CURRENT_DATE"
        );
        
        const todayRevenue = await pool.query(
            "SELECT COALESCE(SUM(total_amount), 0) FROM orders WHERE DATE(created_at) = CURRENT_DATE AND status = 'confirmed'"
        );
        
        const liveOrders = await pool.query(`
            SELECT o.*, u.full_name as customer_name 
            FROM orders o
            JOIN users u ON o.customer_id = u.id
            ORDER BY o.created_at DESC
            LIMIT 10
        `);
        
        const agents = await pool.query(`
            SELECT a.*, u.full_name, u.phone_number
            FROM agents a
            JOIN users u ON a.id = u.id
            WHERE a.is_online = true AND a.is_approved = true
            LIMIT 10
        `);
        
        const recentSignups = await pool.query(`
            SELECT id, full_name, phone_number, user_type, created_at
            FROM users
            ORDER BY created_at DESC
            LIMIT 10
        `);
        
        res.json({
            stats: {
                onlineAgents: parseInt(onlineAgents.rows[0].count) || 0,
                activeUsers: parseInt(activeUsers.rows[0].count) || 0,
                pendingOrders: parseInt(pendingOrders.rows[0].count) || 0,
                todayOrders: parseInt(todayOrders.rows[0].count) || 0,
                todayRevenue: parseFloat(todayRevenue.rows[0].coalesce) || 0,
            },
            liveOrders: liveOrders.rows || [],
            activeAgents: agents.rows || [],
            recentSignups: recentSignups.rows || [],
        });
    } catch (error) {
        console.error('Live dashboard error:', error);
        res.status(500).json({ error: 'Failed to fetch live data' });
    }
});

// ============================================
// ✅ CUSTOMERS
// ============================================
router.get('/customers/list', isAdmin, async (req, res) => {
    try {
        const { search } = req.query;
        
        let query = `
            SELECT id, full_name, phone_number, email, is_active
            FROM users
            WHERE user_type = 'customer' AND is_active = true
        `;
        const params = [];
        
        if (search && search.length > 0) {
            query += ` AND (full_name ILIKE $1 OR phone_number ILIKE $1)`;
            params.push(`%${search}%`);
        }
        
        query += ` ORDER BY full_name LIMIT 50`;
        
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching customers list:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch customers'
        });
    }
});

router.get('/customers', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                u.id,
                u.full_name,
                u.phone_number,
                u.email,
                u.is_active,
                u.is_verified,
                u.user_type,
                u.created_at as joined_at,
                COALESCE(COUNT(o.id), 0) as orders_count,
                COALESCE(SUM(o.total_amount), 0) as total_spent,
                MAX(o.created_at) as last_order,
                COALESCE(AVG(CASE WHEN o.status = 'delivered' THEN o.customer_rating END), 0) as rating
            FROM users u
            LEFT JOIN orders o ON u.id = o.customer_id
            WHERE u.user_type = 'customer'
            GROUP BY u.id, u.full_name, u.phone_number, u.email, u.is_active, u.is_verified, u.user_type, u.created_at
            ORDER BY u.created_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Customers error:', error);
        res.status(500).json({ error: 'Failed to fetch customers' });
    }
});

// ============================================
// GET /api/admin/users — List ALL users (unified)
// ============================================
router.get('/users', isAdmin, async (req, res) => {
  try {
    const {
      search,
      user_type,
      is_active,
      is_verified,
      page = 1,
      limit = 50,
    } = req.query;

    const conditions = [];
    const params = [];
    let paramIdx = 1;

    if (search) {
      conditions.push(
        `(u.full_name ILIKE $${paramIdx} OR u.phone_number ILIKE $${paramIdx} OR u.email ILIKE $${paramIdx})`
      );
      params.push(`%${search}%`);
      paramIdx++;
    }

    if (user_type && user_type !== 'all') {
      conditions.push(`u.user_type = $${paramIdx}`);
      params.push(user_type);
      paramIdx++;
    }

    if (is_active === 'true' || is_active === 'false') {
      conditions.push(`u.is_active = $${paramIdx}`);
      params.push(is_active === 'true');
      paramIdx++;
    }

    if (is_verified === 'true' || is_verified === 'false') {
      conditions.push(`u.email_verified = $${paramIdx}`);
      params.push(is_verified === 'true');
      paramIdx++;
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await pool.query(
      `SELECT COUNT(*) FROM users u ${whereClause}`,
      params
    );
    const total = parseInt(countRes.rows[0].count) || 0;

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const { rows } = await pool.query(
      `SELECT 
         u.id, u.full_name, u.phone_number, u.email, u.user_type,
         u.is_verified, u.email_verified, u.is_active,
         u.wallet_balance, u.created_at, u.last_login,
         u.county, u.sub_county,
         a.business_name, a.partner_code, a.is_online AS agent_is_online,
         a.is_approved AS agent_is_approved, a.profile_photo_url AS agent_photo,
         a.total_deliveries, a.total_earnings, a.current_order_count,
         a.max_order_capacity
       FROM users u
       LEFT JOIN agents a ON a.id = u.id
       ${whereClause}
       ORDER BY u.created_at DESC
       LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`,
      [...params, parseInt(limit), offset]
    );

    res.json({
      users: rows,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      pages: Math.ceil(total / parseInt(limit)),
    });
  } catch (err) {
    console.error('GET /admin/users error:', err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// ============================================
// PATCH /api/admin/users/:id/status — Toggle active/inactive
// ============================================
router.patch('/users/:id/status', isAdmin, async (req, res) => {
  try {
    const { is_active } = req.body;
    const { rows } = await pool.query(
      `UPDATE users SET is_active = $1, updated_at = NOW() 
       WHERE id = $2 RETURNING id, full_name, is_active`,
      [!!is_active, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
    res.json({ success: true, user: rows[0] });
  } catch (err) {
    console.error('PATCH /admin/users/:id/status error:', err);
    res.status(500).json({ error: 'Failed to update status' });
  }
});

router.get('/customers/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT 
                u.id,
                u.full_name,
                u.phone_number,
                u.email,
                u.is_active,
                u.created_at as joined_at,
                COUNT(o.id) as orders_count,
                COALESCE(SUM(o.total_amount), 0) as total_spent,
                MAX(o.created_at) as last_order,
                COALESCE(AVG(o.customer_rating), 0) as rating
            FROM users u
            LEFT JOIN orders o ON u.id = o.customer_id
            WHERE u.id = $1 AND u.user_type = 'customer'
            GROUP BY u.id
        `, [id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Customer not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Customer details error:', error);
        res.status(500).json({ error: 'Failed to fetch customer details' });
    }
});

router.put('/customers/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { full_name, phone_number, email, is_active } = req.body;
        
        const result = await pool.query(
            `UPDATE users 
             SET full_name = $1, phone_number = $2, email = $3, is_active = $4, updated_at = CURRENT_TIMESTAMP
             WHERE id = $5 AND user_type = 'customer'
             RETURNING *`,
            [full_name, phone_number, email, is_active, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Customer not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Update customer error:', error);
        res.status(500).json({ error: 'Failed to update customer' });
    }
});

router.delete('/customers/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query(
            'UPDATE users SET is_active = false, deleted_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_type = \'customer\'',
            [id]
        );
        res.json({ success: true, message: 'Customer moved to trash' });
    } catch (error) {
        console.error('Delete customer error:', error);
        res.status(500).json({ error: 'Failed to delete customer' });
    }
});

router.put('/customers/:id/toggle-status', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { is_active } = req.body;
        
        const result = await pool.query(
            'UPDATE users SET is_active = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_type = \'customer\' RETURNING *',
            [is_active, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Customer not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Toggle customer status error:', error);
        res.status(500).json({ error: 'Failed to toggle customer status' });
    }
});

router.get('/customers/:id/orders', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT 
                o.id,
                o.order_number,
                o.total_amount,
                o.status,
                o.created_at,
                o.updated_at,
                o.quantity,
                o.product_price,
                o.delivery_fee,
                o.payment_method,
                o.payment_status,
                p.name as product_name,
                p.brand_name as product_brand
            FROM orders o
            LEFT JOIN products p ON o.product_id = p.id
            WHERE o.customer_id = $1
            ORDER BY o.created_at DESC
        `, [id]);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching customer orders:', error);
        res.status(500).json({ error: 'Failed to fetch customer orders' });
    }
});

router.get('/customers/:id/payments', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT 
                p.id,
                p.transaction_id,
                p.amount,
                p.payment_method,
                p.status,
                p.created_at,
                p.updated_at,
                p.mpesa_receipt_number
            FROM payments p
            WHERE p.user_id = $1
            ORDER BY p.created_at DESC
        `, [id]);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching customer payments:', error);
        res.json([]);
    }
});

router.get('/customers/:id/chats', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const tableCheck = await pool.query(`
            SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_name = 'chats'
            )
        `);
        
        if (!tableCheck.rows[0].exists) {
            return res.json([]);
        }
        
        const result = await pool.query(`
            SELECT 
                c.id,
                c.message,
                c.created_at,
                c.status,
                u.full_name as agent_name
            FROM chats c
            LEFT JOIN users u ON c.agent_id = u.id
            WHERE c.customer_id = $1
            ORDER BY c.created_at DESC
            LIMIT 20
        `, [id]);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching customer chats:', error);
        res.json([]);
    }
});

router.get('/customers/:id/tickets', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const tableCheck = await pool.query(`
            SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_name = 'support_tickets'
            )
        `);
        
        if (!tableCheck.rows[0].exists) {
            return res.json([]);
        }
        
        const result = await pool.query(`
            SELECT 
                st.id,
                st.subject,
                st.status,
                st.priority,
                st.created_at,
                st.updated_at,
                st.resolved_at
            FROM support_tickets st
            WHERE st.customer_id = $1
            ORDER BY st.created_at DESC
            LIMIT 20
        `, [id]);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching customer tickets:', error);
        res.json([]);
    }
});

// ============================================
// ✅ AGENTS
// Specific paths (list, pending, flagged, live-map, bulk-approve) are
// declared BEFORE /agents/:id so they are not captured as an id.
// ============================================
router.get('/agents/list', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                a.id, 
                a.business_name,
                a.is_approved,
                a.is_active,
                u.full_name,
                u.phone_number
            FROM agents a
            JOIN users u ON a.id = u.id
            WHERE a.is_approved = true AND a.is_active = true
            ORDER BY a.business_name
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching agents list:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch agents'
        });
    }
});

router.get('/agents', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                a.id,
                a.business_name,
                a.partner_code,
                a.is_approved,
                a.is_active,
                a.is_online,
                a.commission_rate,
                a.approval_date,
                a.wallet_balance,
                a.status AS agent_status,
                a.flagged,
                a.created_at,
                a.updated_at,
                u.full_name,
                u.phone_number,
                u.email,
                u.is_verified,
                u.last_login,
                COALESCE(COUNT(DISTINCT o.id), 0) as delivery_count,
                COALESCE(SUM(o.total_amount), 0) as total_revenue,
                COALESCE(AVG(o.customer_rating), 0) as rating
            FROM agents a
            JOIN users u ON a.id = u.id
            LEFT JOIN orders o ON a.id = o.agent_id
            GROUP BY 
                a.id, a.business_name, a.partner_code, a.is_approved, 
                a.is_active, a.is_online, a.commission_rate, a.approval_date, 
                a.wallet_balance, a.status, a.flagged, a.created_at, a.updated_at,
                u.full_name, u.phone_number, u.email, u.is_verified, u.last_login
            ORDER BY delivery_count DESC, a.created_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Admin agents error:', error);
        res.status(500).json({ error: 'Failed to fetch agents' });
    }
});

router.get('/agents/pending', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT u.*, a.* 
            FROM agents a
            JOIN users u ON a.id = u.id
            WHERE a.is_approved = false
            ORDER BY a.created_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Pending agents error:', error);
        res.status(500).json({ error: 'Failed to fetch pending agents' });
    }
});

router.get('/agents/flagged', async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT a.id, a.business_name, a.mpesa_number, a.id_number,
                    a.wallet_balance, a.status, a.flagged, a.flag_reason,
                    a.flagged_at, a.debt_at_flagging,
                    a.breached_at, a.grace_period_ends_at,
                    GREATEST(
                      0,
                      CEIL(EXTRACT(EPOCH FROM (a.grace_period_ends_at - NOW())) / 86400)
                    ) AS days_remaining,
                    u.full_name AS owner_name,
                    u.phone_number AS owner_phone
             FROM agents a
             LEFT JOIN users u ON u.id = a.id
             WHERE a.flagged = TRUE
                OR a.status IN ('GRACE_PERIOD', 'FLAGGED_DEBTOR', 'BLACKLISTED')
             ORDER BY a.flagged_at DESC NULLS LAST, a.breached_at DESC NULLS LAST`
        );
        res.json({ agents: r.rows });
    } catch (err) {
        console.error('listFlagged error:', err);
        res.status(500).json({ error: 'Failed to load agents' });
    }
});

router.get('/agents/live-map', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        a.id, 
        a.business_name, 
        a.is_online, 
        a.is_approved,
        a.is_active,
        ST_Y(a.location::geometry) AS lat,
        ST_X(a.location::geometry) AS lng,
        u.phone_number,
        u.full_name AS owner_name,
        (
          SELECT COUNT(*) 
          FROM orders o 
          WHERE o.agent_id = a.id 
            AND o.status IN ('assigned', 'accepted', 'out_for_delivery')
        ) AS active_orders
      FROM agents a
      LEFT JOIN users u ON u.id = a.id
      WHERE a.is_active = true
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Live map fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch agents' });
  }
});

router.put('/agents/bulk-approve', isAdmin, async (req, res) => {
    try {
        const { agentIds } = req.body;
        const result = await pool.query(
            'UPDATE agents SET is_approved = true, approval_date = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ANY($1) RETURNING *',
            [agentIds]
        );
        res.json(result.rows);
    } catch (error) {
        console.error('Bulk approve error:', error);
        res.status(500).json({ error: 'Failed to bulk approve agents' });
    }
});

router.get('/agents/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT u.*, a.* 
            FROM agents a
            JOIN users u ON a.id = u.id
            WHERE a.id = $1
        `, [id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Agent not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Agent details error:', error);
        res.status(500).json({ error: 'Failed to fetch agent details' });
    }
});

router.put('/agents/:id/approve', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            `UPDATE agents 
             SET is_approved = true, approval_date = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 
             RETURNING *`,
            [id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Agent not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Approve agent error:', error);
        res.status(500).json({ error: 'Failed to approve agent' });
    }
});

router.delete('/agents/:id/reject', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query(
            'UPDATE agents SET is_active = false, deleted_at = CURRENT_TIMESTAMP WHERE id = $1',
            [id]
        );
        res.json({ success: true, message: 'Agent rejected' });
    } catch (error) {
        console.error('Reject agent error:', error);
        res.status(500).json({ error: 'Failed to reject agent' });
    }
});

router.put('/agents/:id/ban', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            'UPDATE agents SET is_active = false, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
            [id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Agent not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Ban agent error:', error);
        res.status(500).json({ error: 'Failed to ban agent' });
    }
});

router.put('/agents/:id/unban', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            'UPDATE agents SET is_active = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
            [id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Agent not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Unban agent error:', error);
        res.status(500).json({ error: 'Failed to unban agent' });
    }
});

router.get('/agents/:id/orders', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        
        const result = await pool.query(`
            SELECT 
                o.id,
                o.order_number,
                o.total_amount,
                o.status,
                o.created_at,
                o.updated_at,
                u.full_name as customer_name,
                u.phone_number as customer_phone,
                p.name as product_name,
                p.brand_name as product_brand,
                o.quantity,
                o.product_price,
                o.delivery_address,
                o.payment_method,
                o.payment_status
            FROM orders o
            LEFT JOIN users u ON o.customer_id = u.id
            LEFT JOIN products p ON o.product_id = p.id
            WHERE o.agent_id = $1
            ORDER BY o.created_at DESC
        `, [id]);
        
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching agent orders:', error);
        res.status(500).json({ error: 'Failed to fetch agent orders' });
    }
});

router.get('/agents/:id/payments', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        
        const result = await pool.query(`
            SELECT 
                p.id,
                p.transaction_id,
                p.amount,
                p.payment_method,
                p.status,
                p.created_at,
                p.updated_at
            FROM payments p
            WHERE p.user_id = $1
            ORDER BY p.created_at DESC
        `, [id]);
        
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching agent payments:', error);
        res.json([]);
    }
});

router.get('/agents/:id/chats', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        
        const tableCheck = await pool.query(`
            SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_name = 'chats'
            )
        `);
        
        if (!tableCheck.rows[0].exists) {
            return res.json([]);
        }
        
        const result = await pool.query(`
            SELECT 
                c.id,
                c.message,
                c.created_at,
                c.status,
                u.full_name as customer_name
            FROM chats c
            LEFT JOIN users u ON c.customer_id = u.id
            WHERE c.agent_id = $1
            ORDER BY c.created_at DESC
            LIMIT 20
        `, [id]);
        
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching agent chats:', error);
        res.json([]);
    }
});

router.get('/agents/:id/tickets', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        
        const tableCheck = await pool.query(`
            SELECT EXISTS (
                SELECT FROM information_schema.tables 
                WHERE table_name = 'support_tickets'
            )
        `);
        
        if (!tableCheck.rows[0].exists) {
            return res.json([]);
        }
        
        const result = await pool.query(`
            SELECT 
                st.id,
                st.subject,
                st.status,
                st.priority,
                st.created_at,
                st.updated_at
            FROM support_tickets st
            WHERE st.agent_id = $1
            ORDER BY st.created_at DESC
            LIMIT 20
        `, [id]);
        
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching agent tickets:', error);
        res.json([]);
    }
});

// ============================================
// ✅ PRODUCTS
// Specific paths (list, bulk) are declared BEFORE /products/:id.
// ============================================
router.get('/products/list', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                id, 
                name, 
                brand_name, 
                base_price, 
                product_type,
                is_active
            FROM products
            WHERE is_active = true
            ORDER BY brand_name, name
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching products list:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch products'
        });
    }
});

router.delete('/products/bulk', isAdmin, async (req, res) => {
    try {
        const { productIds } = req.body;
        const result = await pool.query(
            'UPDATE products SET is_active = false, deleted_at = CURRENT_TIMESTAMP WHERE id = ANY($1) RETURNING id',
            [productIds]
        );
        res.json({ deleted: result.rows.length });
    } catch (error) {
        console.error('Bulk delete error:', error);
        res.status(500).json({ error: 'Failed to bulk delete products' });
    }
});

router.get('/products', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT * FROM products ORDER BY brand_name, name'
        );
        res.json(result.rows);
    } catch (error) {
        console.error('Products error:', error);
        res.status(500).json({ error: 'Failed to fetch products' });
    }
});

router.get('/products/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            'SELECT * FROM products WHERE id = $1',
            [id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Product not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Product details error:', error);
        res.status(500).json({ error: 'Failed to fetch product details' });
    }
});

router.post('/products', isAdmin, async (req, res) => {
    try {
        const { brand_name, weight_kg, product_type, name, description, base_price, delivery_price_per_km, image_url } = req.body;
        
        const result = await pool.query(
            `INSERT INTO products (brand_name, weight_kg, product_type, name, description, base_price, delivery_price_per_km, image_url)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING *`,
            [brand_name, weight_kg, product_type, name, description, base_price, delivery_price_per_km || 10, image_url]
        );
        
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Create product error:', error);
        res.status(500).json({ error: 'Failed to create product' });
    }
});

router.put('/products/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { brand_name, weight_kg, product_type, name, description, base_price, delivery_price_per_km, image_url, is_active } = req.body;
        
        const result = await pool.query(
            `UPDATE products SET 
                brand_name = $1, 
                weight_kg = $2, 
                product_type = $3, 
                name = $4, 
                description = $5, 
                base_price = $6, 
                delivery_price_per_km = $7,
                image_url = $8, 
                is_active = $9,
                updated_at = CURRENT_TIMESTAMP
             WHERE id = $10 
             RETURNING *`,
            [brand_name, weight_kg, product_type, name, description, base_price, delivery_price_per_km || 10, image_url, is_active, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Product not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Update product error:', error);
        res.status(500).json({ error: 'Failed to update product' });
    }
});

router.delete('/products/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query(
            'UPDATE products SET is_active = false, deleted_at = CURRENT_TIMESTAMP WHERE id = $1',
            [id]
        );
        res.json({ success: true, message: 'Product moved to trash' });
    } catch (error) {
        console.error('Delete product error:', error);
        res.status(500).json({ error: 'Failed to delete product' });
    }
});

router.put('/products/:id/toggle-status', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { is_active } = req.body;
        
        const result = await pool.query(
            'UPDATE products SET is_active = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
            [is_active, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Product not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Toggle product status error:', error);
        res.status(500).json({ error: 'Failed to toggle product status' });
    }
});

router.get('/products/:id/price-history', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            `SELECT * FROM product_price_history 
             WHERE product_id = $1 
             ORDER BY created_at DESC`,
            [id]
        );
        res.json(result.rows || []);
    } catch (error) {
        console.error('Price history error:', error);
        res.json([]);
    }
});

// ============================================
// INVENTORY MANAGEMENT
// ============================================
router.get('/inventory', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                ai.*,
                p.name as product_name,
                p.brand_name,
                p.base_price
            FROM agent_inventory ai
            JOIN products p ON ai.product_id = p.id
            ORDER BY p.brand_name
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Inventory error:', error);
        res.json([]);
    }
});

router.put('/inventory/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { stock_quantity, min_stock_level, max_stock_level } = req.body;
        
        const result = await pool.query(
            `UPDATE agent_inventory 
             SET stock_quantity = $1, min_stock_level = $2, max_stock_level = $3, updated_at = CURRENT_TIMESTAMP
             WHERE id = $4
             RETURNING *`,
            [stock_quantity, min_stock_level, max_stock_level, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Inventory item not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Update inventory error:', error);
        res.status(500).json({ error: 'Failed to update inventory' });
    }
});

// ============================================
// ORDERS MANAGEMENT
// Specific paths (live-tracking, bulk-status, customer/:id) are declared
// BEFORE /orders/:id so they are not captured as an id.
// ============================================
router.get('/orders', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                o.id,
                o.order_number,
                o.customer_id,
                o.agent_id,
                o.status,
                o.payment_status,
                o.payment_method,
                o.total_amount,
                o.delivery_address,
                o.special_instructions as delivery_instructions,
                o.created_at,
                o.updated_at,
                u.full_name as customer_name,
                u.phone_number as customer_phone,
                u.email as customer_email,
                COALESCE(a.business_name, 'Unassigned') as agent_business,
                p.name as product_name,
                o.quantity,
                o.product_price as unit_price
            FROM orders o
            LEFT JOIN users u ON o.customer_id = u.id
            LEFT JOIN agents a ON o.agent_id = a.id
            LEFT JOIN products p ON o.product_id = p.id
            ORDER BY o.created_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Orders error:', error);
        res.status(500).json({ error: 'Failed to fetch orders' });
    }
});

router.get('/orders/live-tracking', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        o.id AS order_id,
        o.order_number,
        o.status,
        o.agent_current_lat AS agent_lat,
        o.agent_current_lng AS agent_lng,
        o.customer_latitude AS customer_lat,
        o.customer_longitude AS customer_lng,
        a.business_name AS agent_name,
        u.phone_number AS agent_phone
      FROM orders o
      JOIN agents a ON a.id = o.agent_id
      LEFT JOIN users u ON u.id = a.id
      WHERE o.status IN ('accepted', 'out_for_delivery')
      ORDER BY o.updated_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Live tracking error:', err);
    res.status(500).json({ error: 'Failed to fetch live orders' });
  }
});

router.put('/orders/bulk-status', isAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const { orderIds, status } = req.body;
        
        const validStatuses = ['pending', 'assigned', 'accepted', 'picked_up', 'out_for_delivery', 'delivered', 'confirmed', 'cancelled'];
        if (!validStatuses.includes(status)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Invalid status' });
        }
        
        const result = await client.query(
            'UPDATE orders SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = ANY($2) RETURNING id, customer_id, agent_id, status, order_number, updated_at',
            [status, orderIds]
        );

        // ── Marketer commissions for each newly-delivered order (customer + agent) ──
        if (status === 'delivered') {
            for (const order of result.rows) {
                await processFirstOrderCommission(client, order.id, order.customer_id);
                await processFirstAgentCommission(client, order.id, order.agent_id);
            }
        }

        await client.query('COMMIT');
        res.json(result.rows);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Bulk update error:', error);
        res.status(500).json({ error: 'Failed to bulk update orders', detail: error.message });
    } finally {
        client.release();
    }
});

router.get('/orders/customer/:customerId', isAdmin, async (req, res) => {
    try {
        const { customerId } = req.params;
        
        const result = await pool.query(`
            SELECT 
                o.*,
                p.name as product_name,
                p.brand_name as product_brand,
                u.full_name as customer_name,
                u.phone_number as customer_phone,
                a.business_name as agent_name
            FROM orders o
            LEFT JOIN products p ON o.product_id = p.id
            LEFT JOIN users u ON o.customer_id = u.id
            LEFT JOIN agents a ON o.agent_id = a.id
            WHERE o.customer_id = $1
            ORDER BY o.created_at DESC
        `, [customerId]);
        
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching customer orders:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch customer orders'
        });
    }
});

router.get('/orders/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT 
                o.*,
                u.full_name as customer_name,
                u.phone_number as customer_phone,
                u.email as customer_email,
                COALESCE(a.business_name, 'Unassigned') as agent_business,
                p.name as product_name,
                p.brand_name as product_brand
            FROM orders o
            LEFT JOIN users u ON o.customer_id = u.id
            LEFT JOIN agents a ON o.agent_id = a.id
            LEFT JOIN products p ON o.product_id = p.id
            WHERE o.id = $1
        `, [id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Order not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Order details error:', error);
        res.status(500).json({ error: 'Failed to fetch order details' });
    }
});

router.put('/orders/:id/status', isAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const { id } = req.params;
        const { status } = req.body;
        
        const validStatuses = ['pending', 'assigned', 'accepted', 'picked_up', 'out_for_delivery', 'delivered', 'confirmed', 'cancelled', 'declined'];
        if (!validStatuses.includes(status)) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                message: `Invalid status. Must be one of: ${validStatuses.join(', ')}`
            });
        }
        
        const checkOrder = await client.query(
            'SELECT id FROM orders WHERE id = $1',
            [id]
        );
        
        if (checkOrder.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                message: 'Order not found'
            });
        }
        
        const result = await client.query(
            `UPDATE orders 
             SET status = $1, 
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING 
                id, 
                order_number, 
                status, 
                updated_at,
                customer_id,
                agent_id`,
            [status, id]
        );
        
        const updatedOrder = result.rows[0];

        // ── Marketer commissions on first delivered order (customer + agent) ──
        if (status === 'delivered' && updatedOrder) {
            await processFirstOrderCommission(client, updatedOrder.id, updatedOrder.customer_id);
            await processFirstAgentCommission(client, updatedOrder.id, updatedOrder.agent_id);
        }

        await client.query('COMMIT');
        
        res.json({
            success: true,
            message: 'Order status updated successfully',
            data: updatedOrder
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Update order status error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to update order status',
            detail: error.message
        });
    } finally {
        client.release();
    }
});

router.put('/orders/:id/cancel', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;
        
        const result = await pool.query(
            `UPDATE orders 
             SET status = 'cancelled', 
                 cancelled_at = CURRENT_TIMESTAMP,
                 cancellation_reason = $1,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING *`,
            [reason || 'Cancelled by admin', id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Order not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Cancel order error:', error);
        res.status(500).json({ error: 'Failed to cancel order' });
    }
});

router.put('/orders/:id/assign-agent', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { agent_id } = req.body;
        
        if (!agent_id) {
            return res.status(400).json({
                success: false,
                message: 'Agent ID is required'
            });
        }
        
        const orderCheck = await pool.query(
            'SELECT id, status FROM orders WHERE id = $1',
            [id]
        );
        
        if (orderCheck.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Order not found'
            });
        }
        
        const agentCheck = await pool.query(
            'SELECT id, business_name FROM agents WHERE id = $1 AND is_approved = true',
            [agent_id]
        );
        
        if (agentCheck.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Approved agent not found'
            });
        }
        
        const result = await pool.query(
            `UPDATE orders 
             SET 
                 agent_id = $1, 
                 status = 'assigned',
                 assigned_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING 
                id, 
                order_number, 
                agent_id, 
                status,
                assigned_at,
                updated_at`,
            [agent_id, id]
        );
        
        res.json({
            success: true,
            message: 'Agent assigned successfully. Order status updated to assigned.',
            data: result.rows[0]
        });
        
    } catch (error) {
        console.error('Assign agent error:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to assign agent',
            error: error.message
        });
    }
});

router.post('/orders/create', isAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const {
            customer_id,
            product_id,
            quantity,
            agent_id,
            delivery_address,
            special_instructions,
            payment_method,
            payment_status,
            delivery_fee,
        } = req.body;

        const customerCheck = await client.query(
            'SELECT id, full_name, phone_number FROM users WHERE id = $1 AND user_type = \'customer\' AND is_active = true',
            [customer_id]
        );
        
        if (customerCheck.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                message: 'Customer not found or inactive'
            });
        }
        
        const customer = customerCheck.rows[0];
        
        const productCheck = await client.query(
            'SELECT id, name, brand_name, base_price FROM products WHERE id = $1 AND is_active = true',
            [product_id]
        );
        
        if (productCheck.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                message: 'Product not found or inactive'
            });
        }
        
        const product = productCheck.rows[0];
        
        let agentInfo = null;
        let orderStatus = 'pending';
        
        if (agent_id) {
            const agentCheck = await client.query(
                'SELECT id, business_name FROM agents WHERE id = $1 AND is_approved = true AND is_active = true',
                [agent_id]
            );
            
            if (agentCheck.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    message: 'Agent not found, not approved, or inactive'
                });
            }
            agentInfo = agentCheck.rows[0];
            orderStatus = 'assigned';
        }
        
        if (!quantity || quantity < 1) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                message: 'Quantity must be at least 1'
            });
        }
        
        if (!delivery_address) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                success: false,
                message: 'Delivery address is required'
            });
        }

        const unit_price = parseFloat(product.base_price);
        const subtotal = unit_price * quantity;
        const deliveryFee = parseFloat(delivery_fee) || 100;
        const total = subtotal + deliveryFee;
        
        const timestamp = Date.now().toString().slice(-8);
        const random = Math.random().toString(36).substring(2, 6).toUpperCase();
        const orderNumber = `ADM${timestamp}${random}`;
        
        const insertResult = await client.query(
            `INSERT INTO orders (
                order_number,
                customer_id,
                agent_id,
                product_id,
                quantity,
                product_price,
                delivery_fee,
                total_amount,
                delivery_address,
                special_instructions,
                status,
                payment_method,
                payment_status,
                assigned_at,
                created_at,
                updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), NOW())
            RETURNING id, order_number, status, total_amount, created_at, assigned_at`,
            [
                orderNumber,
                customer_id,
                agent_id || null,
                product_id,
                quantity,
                unit_price,
                deliveryFee,
                total,
                delivery_address,
                special_instructions || null,
                orderStatus,
                payment_method || 'cash',
                payment_status || 'pending',
                agent_id ? new Date() : null
            ]
        );
        
        const order = insertResult.rows[0];
        
        try {
            const itemCheck = await client.query(`
                SELECT EXISTS (
                    SELECT FROM information_schema.tables 
                    WHERE table_name = 'order_items'
                )
            `);
            
            if (itemCheck.rows[0].exists) {
                await client.query(
                    `INSERT INTO order_items (
                        order_id,
                        product_id,
                        quantity,
                        unit_price,
                        total_price
                    ) VALUES ($1, $2, $3, $4, $5)`,
                    [order.id, product_id, quantity, unit_price, subtotal]
                );
            }
        } catch (err) {
            console.log('Note: order_items insert skipped:', err.message);
        }
        
        await client.query('COMMIT');
        
        res.status(201).json({
            success: true,
            message: agent_id 
                ? 'Order created and assigned to agent successfully!' 
                : 'Order created successfully for customer',
            data: {
                order: {
                    id: order.id,
                    order_number: order.order_number,
                    status: order.status,
                    total_amount: order.total_amount,
                    created_at: order.created_at,
                    assigned_at: order.assigned_at
                },
                customer: {
                    id: customer.id,
                    full_name: customer.full_name,
                    phone_number: customer.phone_number
                },
                product: {
                    id: product.id,
                    name: product.name,
                    brand_name: product.brand_name,
                    price: unit_price
                },
                quantity: quantity,
                delivery_address: delivery_address,
                agent: agentInfo ? {
                    id: agentInfo.id,
                    business_name: agentInfo.business_name
                } : null,
                payment: {
                    method: payment_method || 'cash',
                    status: payment_status || 'pending'
                }
            }
        });
        
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Admin create order error:', error);
        
        res.status(500).json({
            success: false,
            message: 'Failed to create order',
            error: error.message
        });
    } finally {
        client.release();
    }
});

// ============================================
// LIVE AGENT TRACKING
// ============================================
router.get('/withdrawals', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT w.*, 
                   u.full_name as agent_name,
                   u.phone_number as agent_phone
            FROM withdrawals w
            LEFT JOIN users u ON w.agent_id = u.id
            ORDER BY w.requested_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Withdrawals error:', error);
        res.json([]);
    }
});

// ============================================
// WITHDRAWALS MANAGEMENT
// ============================================
router.get('/withdrawals/pending', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT w.*, 
                   u.full_name as agent_name,
                   u.phone_number as agent_phone
            FROM withdrawals w
            LEFT JOIN users u ON w.agent_id = u.id
            WHERE w.status = 'pending'
            ORDER BY w.requested_at ASC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Pending withdrawals error:', error);
        res.json([]);
    }
});

router.put('/withdrawals/:id/process', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;
        
        const result = await pool.query(
            `UPDATE withdrawals 
             SET status = $1, 
                 processed_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING *`,
            [status, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Withdrawal not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Process withdrawal error:', error);
        res.status(500).json({ error: 'Failed to process withdrawal' });
    }
});

router.put('/withdrawals/:id/approve', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            `UPDATE withdrawals 
             SET status = 'approved', 
                 processed_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Withdrawal not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Approve withdrawal error:', error);
        res.status(500).json({ error: 'Failed to approve withdrawal' });
    }
});

router.put('/withdrawals/:id/reject', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            `UPDATE withdrawals 
             SET status = 'rejected', 
                 processed_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Withdrawal not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Reject withdrawal error:', error);
        res.status(500).json({ error: 'Failed to reject withdrawal' });
    }
});

router.put('/withdrawals/:id/mark-paid', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            `UPDATE withdrawals 
             SET status = 'paid', 
                 paid_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Withdrawal not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Mark paid error:', error);
        res.status(500).json({ error: 'Failed to mark as paid' });
    }
});

// ============================================
// PROMOTIONS
// ============================================
router.get('/promotions', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT * FROM promotions 
            ORDER BY created_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Promotions error:', error);
        res.json([]);
    }
});

router.post('/promotions', isAdmin, async (req, res) => {
    try {
        const { code, type, value, min_order, max_discount, expires_at, is_active } = req.body;
        
        const result = await pool.query(
            `INSERT INTO promotions (code, type, value, min_order, max_discount, expires_at, is_active)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING *`,
            [code, type, value, min_order, max_discount, expires_at, is_active]
        );
        
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Create promotion error:', error);
        res.status(500).json({ error: 'Failed to create promotion' });
    }
});

router.put('/promotions/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { code, type, value, min_order, max_discount, expires_at, is_active } = req.body;
        
        const result = await pool.query(
            `UPDATE promotions 
             SET code = $1, type = $2, value = $3, min_order = $4, max_discount = $5, expires_at = $6, is_active = $7, updated_at = CURRENT_TIMESTAMP
             WHERE id = $8
             RETURNING *`,
            [code, type, value, min_order, max_discount, expires_at, is_active, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Promotion not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Update promotion error:', error);
        res.status(500).json({ error: 'Failed to update promotion' });
    }
});

router.delete('/promotions/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query('DELETE FROM promotions WHERE id = $1', [id]);
        res.json({ success: true });
    } catch (error) {
        console.error('Delete promotion error:', error);
        res.status(500).json({ error: 'Failed to delete promotion' });
    }
});

// ============================================
// SETTINGS
// Note: GET /settings/:group is declared before GET /settings/:key, so
// /settings/:key only matches if the path is not already a group name.
// Renaming the key route (e.g. /settings/key/:key) would need a frontend change.
// ============================================
router.get('/settings', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT key, value, group_name, updated_at FROM settings ORDER BY group_name, key'
        );
        
        const settingsObj = {};
        result.rows.forEach(row => {
            settingsObj[row.key] = row.value;
        });
        
        res.json(settingsObj);
    } catch (error) {
        console.error('Settings error:', error);
        res.status(500).json({ error: 'Failed to fetch settings' });
    }
});

router.get('/settings/:group', isAdmin, async (req, res) => {
    try {
        const { group } = req.params;
        const result = await pool.query(
            'SELECT key, value FROM settings WHERE group_name = $1',
            [group]
        );
        
        const settingsObj = {};
        result.rows.forEach(row => {
            settingsObj[row.key] = row.value;
        });
        
        res.json(settingsObj);
    } catch (error) {
        console.error('Settings group error:', error);
        res.status(500).json({ error: 'Failed to fetch settings' });
    }
});

router.get('/settings/:key', isAdmin, async (req, res) => {
    try {
        const { key } = req.params;
        const result = await pool.query(
            'SELECT value FROM settings WHERE key = $1',
            [key]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Setting not found' });
        }
        
        res.json(result.rows[0].value);
    } catch (error) {
        console.error('Setting error:', error);
        res.status(500).json({ error: 'Failed to fetch setting' });
    }
});

router.put('/settings', isAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        
        const settings = req.body;
        
        for (const [key, value] of Object.entries(settings)) {
            await client.query(
                `INSERT INTO settings (key, value, group_name, updated_at)
                 VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
                 ON CONFLICT (key) DO UPDATE SET 
                     value = EXCLUDED.value,
                     updated_at = CURRENT_TIMESTAMP`,
                [key, value, key]
            );
        }
        
        await client.query('COMMIT');
        
        res.json({
            success: true,
            message: 'Settings updated successfully',
            updated_at: new Date().toISOString()
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Update settings error:', error);
        res.status(500).json({ error: 'Failed to update settings' });
    } finally {
        client.release();
    }
});

router.put('/settings/:key', isAdmin, async (req, res) => {
    try {
        const { key } = req.params;
        const value = req.body;
        
        const result = await pool.query(
            `INSERT INTO settings (key, value, group_name, updated_at)
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT (key) DO UPDATE SET 
                 value = EXCLUDED.value,
                 updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [key, value, key]
        );
        
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Update setting error:', error);
        res.status(500).json({ error: 'Failed to update setting' });
    }
});

router.post('/settings/reset', isAdmin, async (req, res) => {
    try {
        const defaultSettings = {
            general: {
                app_name: 'Gas Mtaani',
                contact_email: 'support@gasmtaani.co.ke',
                contact_phone: '0712345678',
                support_hours: '8:00 AM - 10:00 PM',
            },
            delivery: {
                max_radius: 5,
                base_fee: 50,
                fee_per_km: 10,
                night_delivery_fee: 50,
                peak_hours_surcharge: 20,
                peak_hours: '6:00 PM - 9:00 PM',
            },
            commission: {
                admin_commission: 10,
                agent_commission: 90,
                min_commission: 50,
            },
            payments: {
                mpesa_shortcode: '174379',
                mpesa_consumer_key: '',
                mpesa_passkey: '',
            },
            notifications: {
                sms_provider: "Africa's Talking",
                push_enabled: true,
                email_enabled: true,
                push_api_key: '',
            },
        };
        
        for (const [key, value] of Object.entries(defaultSettings)) {
            await pool.query(
                `INSERT INTO settings (key, value, group_name, updated_at)
                 VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
                 ON CONFLICT (key) DO UPDATE SET 
                     value = EXCLUDED.value,
                     updated_at = CURRENT_TIMESTAMP`,
                [key, value, key]
            );
        }
        
        res.json({
            success: true,
            message: 'Settings reset to defaults',
            defaults: defaultSettings
        });
    } catch (error) {
        console.error('Reset settings error:', error);
        res.status(500).json({ error: 'Failed to reset settings' });
    }
});

// ============================================
// SUPPORT TICKETS
// ============================================
router.get('/support/tickets', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                st.*,
                u.full_name as customer_name,
                u.phone_number as customer_phone,
                u.email as customer_email
            FROM support_tickets st
            LEFT JOIN users u ON st.customer_id = u.id
            ORDER BY st.created_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Support tickets error:', error);
        res.json([]);
    }
});

router.get('/support/tickets/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT 
                st.*,
                u.full_name as customer_name,
                u.phone_number as customer_phone,
                u.email as customer_email
            FROM support_tickets st
            LEFT JOIN users u ON st.customer_id = u.id
            WHERE st.id = $1
        `, [id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Ticket not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Ticket details error:', error);
        res.status(500).json({ error: 'Failed to fetch ticket details' });
    }
});

router.put('/support/tickets/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { status, priority, assigned_to } = req.body;
        
        const result = await pool.query(
            `UPDATE support_tickets 
             SET status = COALESCE($1, status),
                 priority = COALESCE($2, priority),
                 assigned_to = COALESCE($3, assigned_to),
                 resolved_at = CASE WHEN $1 = 'resolved' THEN CURRENT_TIMESTAMP ELSE resolved_at END,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $4
             RETURNING *`,
            [status, priority, assigned_to, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Ticket not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Update ticket error:', error);
        res.status(500).json({ error: 'Failed to update ticket' });
    }
});

router.post('/support/tickets/:id/reply', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { message } = req.body;
        
        await pool.query(
            `UPDATE support_tickets 
             SET status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [id]
        );
        
        res.json({ success: true, message: 'Reply sent successfully' });
    } catch (error) {
        console.error('Reply error:', error);
        res.status(500).json({ error: 'Failed to send reply' });
    }
});

router.delete('/support/tickets/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query('DELETE FROM support_tickets WHERE id = $1', [id]);
        res.json({ success: true });
    } catch (error) {
        console.error('Delete ticket error:', error);
        res.status(500).json({ error: 'Failed to delete ticket' });
    }
});

// ============================================
// SUPPORT CALLS (Agora live audio — browser ↔ mobile)
// ============================================
router.get('/support-calls/pending', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT 
         sc.id, 
         sc.caller_id, 
         sc.caller_type, 
         sc.channel_name, 
         sc.status,
         sc.created_at,
         u.full_name AS caller_name,
         u.phone_number AS caller_phone
       FROM support_calls sc
       LEFT JOIN users u ON u.id = sc.caller_id
       WHERE sc.status = 'ringing'
       ORDER BY sc.created_at ASC
       LIMIT 5`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Pending support calls error:', err);
    res.status(500).json({ error: 'Failed to fetch pending calls' });
  }
});

// GET all ringing + answered calls (for the call page)
router.get('/support-calls/active', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT 
         sc.id,
         sc.caller_id,
         sc.caller_type,
         sc.channel_name,
         sc.status,
         sc.created_at,
         sc.answered_at,
         u.full_name AS caller_name,
         u.phone_number AS caller_phone
       FROM support_calls sc
       LEFT JOIN users u ON u.id = sc.caller_id
       WHERE sc.status IN ('ringing', 'answered')
       ORDER BY 
         CASE WHEN sc.status = 'ringing' THEN 0 ELSE 1 END,
         sc.created_at DESC
       LIMIT 20`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Active support calls error:', err);
    res.status(500).json({ error: 'Failed to fetch active calls' });
  }
});

router.post('/support-calls/:callId/answer', isAdmin, async (req, res) => {
  try {
    const { callId } = req.params;
    const adminId = req.user.id;

    if (!APP_ID) {
      return res.status(500).json({ error: 'Agora not configured on server' });
    }

    const callRes = await pool.query(
      `SELECT id, channel_name, status FROM support_calls WHERE id = $1`,
      [callId]
    );

    if (callRes.rows.length === 0) {
      return res.status(404).json({ error: 'Support call not found' });
    }

    const call = callRes.rows[0];
    if (call.status !== 'ringing') {
      return res.status(400).json({ error: `Call is already ${call.status}` });
    }

    const uid = Math.floor(Math.random() * 1000000) + 1000;
    const token = generateToken(call.channel_name, uid, 3600);

    await pool.query(
      `UPDATE support_calls
       SET status = 'answered', admin_id = $1, answered_at = NOW()
       WHERE id = $2`,
      [adminId, callId]
    );

    res.json({
      success: true,
      token,
      app_id: APP_ID,
      channel_name: call.channel_name,
      uid,
      expires_in: 3600,
    });
  } catch (err) {
    console.error('Answer support call error:', err);
    res.status(500).json({ error: 'Failed to answer support call' });
  }
});

// Ending a call: if it was still ringing, it is recorded as 'missed'
// (nobody picked up); if it had been answered, it is recorded as 'ended'.
router.post('/support-calls/:callId/end', isAdmin, async (req, res) => {
  try {
    const { callId } = req.params;
    await pool.query(
      `UPDATE support_calls
       SET status = CASE WHEN status = 'ringing' THEN 'missed' ELSE 'ended' END,
           ended_at = NOW()
       WHERE id = $1 AND status IN ('ringing', 'answered')`,
      [callId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('End support call error:', err);
    res.status(500).json({ error: 'Failed to end support call' });
  }
});

// Status the admin call center polls while ringing.
router.get('/support-calls/:callId/status', isAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, status, push_status, answered_at, ended_at
       FROM support_calls
       WHERE id = $1`,
      [req.params.callId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Call not found' });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error('Support call status error:', err);
    res.status(500).json({ error: 'Failed to fetch call status' });
  }
});

// ============================================
// NOTIFICATIONS
// ============================================
router.get('/notifications', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                n.*,
                u.full_name as user_name
            FROM notifications n
            LEFT JOIN users u ON n.user_id = u.id
            ORDER BY n.created_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Notifications error:', error);
        res.json([]);
    }
});

router.post('/notifications', isAdmin, async (req, res) => {
    try {
        const { title, message, type, send_to, user_id } = req.body;
        
        const result = await pool.query(
            `INSERT INTO notifications (title, message, type, send_to, user_id, status, sent_at)
             VALUES ($1, $2, $3, $4, $5, 'sent', CURRENT_TIMESTAMP)
             RETURNING *`,
            [title, message, type, send_to || 'all', user_id || null]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Create notification error:', error);
        res.status(500).json({ error: 'Failed to send notification' });
    }
});

router.delete('/notifications/:id', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query('DELETE FROM notifications WHERE id = $1', [id]);
        res.json({ success: true });
    } catch (error) {
        console.error('Delete notification error:', error);
        res.status(500).json({ error: 'Failed to delete notification' });
    }
});

router.put('/notifications/:id/read', isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            'UPDATE notifications SET is_read = true WHERE id = $1 RETURNING *',
            [id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Notification not found' });
        }
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Mark read error:', error);
        res.status(500).json({ error: 'Failed to mark as read' });
    }
});

// ============================================
// ANALYTICS
// ============================================
router.get('/analytics', isAdmin, async (req, res) => {
    try {
        const revenue = await pool.query(`
            SELECT 
                COALESCE(SUM(o.total_amount), 0) as total_revenue,
                COALESCE(SUM(o.total_amount) FILTER (WHERE DATE(o.created_at) = CURRENT_DATE), 0) as daily_revenue,
                COALESCE(SUM(o.total_amount) FILTER (WHERE DATE(o.created_at) >= DATE_TRUNC('month', CURRENT_DATE)), 0) as monthly_revenue,
                COALESCE(SUM(o.total_amount) FILTER (WHERE DATE(o.created_at) >= DATE_TRUNC('year', CURRENT_DATE)), 0) as yearly_revenue
            FROM orders o
            WHERE o.status IN ('confirmed', 'delivered')
        `);
        
        const orders = await pool.query(`
            SELECT 
                COUNT(*) as total_orders,
                COALESCE(AVG(o.total_amount), 0) as avg_order_value,
                COUNT(*) FILTER (WHERE DATE(o.created_at) = CURRENT_DATE) as today_orders,
                COUNT(*) FILTER (WHERE DATE(o.created_at) >= DATE_TRUNC('month', CURRENT_DATE)) as monthly_orders
            FROM orders o
            WHERE o.status IN ('confirmed', 'delivered')
        `);
        
        const topAgents = await pool.query(`
            SELECT 
                a.business_name,
                COUNT(o.id) as delivery_count,
                COALESCE(SUM(o.total_amount), 0) as revenue,
                COALESCE(AVG(o.customer_rating), 0) as rating
            FROM agents a
            LEFT JOIN orders o ON a.id = o.agent_id AND o.status IN ('confirmed', 'delivered')
            GROUP BY a.id, a.business_name
            ORDER BY delivery_count DESC
            LIMIT 5
        `);
        
        const customers = await pool.query(`
            SELECT 
                COUNT(*) as total_customers,
                COUNT(*) FILTER (WHERE u.created_at >= DATE_TRUNC('month', CURRENT_DATE)) as new_customers,
                COUNT(DISTINCT o.customer_id) FILTER (WHERE o.created_at >= DATE_TRUNC('month', CURRENT_DATE)) as repeat_customers
            FROM users u
            LEFT JOIN orders o ON u.id = o.customer_id AND o.created_at >= DATE_TRUNC('month', CURRENT_DATE)
            WHERE u.user_type = 'customer'
        `);
        
        res.json({
            revenue: revenue.rows[0] || {},
            orders: orders.rows[0] || {},
            topAgents: topAgents.rows || [],
            customers: customers.rows[0] || {},
        });
    } catch (error) {
        console.error('Analytics error:', error);
        res.status(500).json({ error: 'Failed to fetch analytics' });
    }
});

// ============================================
// REPORTS
// ============================================
router.get('/reports/sales', isAdmin, async (req, res) => {
    try {
        const { start_date, end_date } = req.query;
        
        const result = await pool.query(`
            SELECT 
                DATE(o.created_at) as date,
                COUNT(*) as orders,
                COALESCE(SUM(o.total_amount), 0) as revenue,
                COALESCE(AVG(o.total_amount), 0) as avg_order
            FROM orders o
            WHERE o.status IN ('confirmed', 'delivered')
                AND ($1::date IS NULL OR DATE(o.created_at) >= $1)
                AND ($2::date IS NULL OR DATE(o.created_at) <= $2)
            GROUP BY DATE(o.created_at)
            ORDER BY DATE(o.created_at) DESC
        `, [start_date || null, end_date || null]);
        
        res.json(result.rows);
    } catch (error) {
        console.error('Sales report error:', error);
        res.status(500).json({ error: 'Failed to generate sales report' });
    }
});

router.get('/reports/agents', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                a.business_name,
                COUNT(o.id) as deliveries,
                COALESCE(SUM(o.total_amount), 0) as revenue,
                COALESCE(AVG(o.customer_rating), 0) as rating,
                COALESCE(SUM(o.total_amount) * 0.1, 0) as commission
            FROM agents a
            LEFT JOIN orders o ON a.id = o.agent_id AND o.status = 'confirmed'
            GROUP BY a.id, a.business_name
            ORDER BY deliveries DESC
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Agent report error:', error);
        res.status(500).json({ error: 'Failed to generate agent report' });
    }
});

router.get('/reports/customers', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                u.full_name,
                u.phone_number,
                COUNT(o.id) as orders,
                COALESCE(SUM(o.total_amount), 0) as spent,
                MAX(o.created_at) as last_order
            FROM users u
            LEFT JOIN orders o ON u.id = o.customer_id AND o.status = 'confirmed'
            WHERE u.user_type = 'customer'
            GROUP BY u.id, u.full_name, u.phone_number
            ORDER BY spent DESC
            LIMIT 50
        `);
        res.json(result.rows);
    } catch (error) {
        console.error('Customer report error:', error);
        res.status(500).json({ error: 'Failed to generate customer report' });
    }
});

// ============================================
// TRASH
// ============================================
router.get('/trash', isAdmin, async (req, res) => {
    try {
        const customers = await pool.query(
            "SELECT 'customer' as type, id, full_name as name, phone_number, deleted_at FROM users WHERE is_active = false AND user_type = 'customer'"
        );
        
        const agents = await pool.query(
            "SELECT 'agent' as type, a.id, u.full_name as name, u.phone_number, a.deleted_at FROM agents a JOIN users u ON a.id = u.id WHERE a.is_active = false"
        );
        
        const products = await pool.query(
            "SELECT 'product' as type, id, name, brand_name, deleted_at FROM products WHERE is_active = false"
        );
        
        const orders = await pool.query(
            "SELECT 'order' as type, id, order_number as name, total_amount, cancelled_at as deleted_at FROM orders WHERE status = 'cancelled'"
        );
        
        const allItems = [...customers.rows, ...agents.rows, ...products.rows, ...orders.rows];
        res.json(allItems);
    } catch (error) {
        console.error('Trash error:', error);
        res.json([]);
    }
});

router.put('/trash/restore/:type/:id', isAdmin, async (req, res) => {
    try {
        const { type, id } = req.params;
        
        switch(type) {
            case 'customer':
                await pool.query('UPDATE users SET is_active = true, deleted_at = NULL WHERE id = $1', [id]);
                break;
            case 'agent':
                await pool.query('UPDATE agents SET is_active = true, deleted_at = NULL WHERE id = $1', [id]);
                break;
            case 'product':
                await pool.query('UPDATE products SET is_active = true, deleted_at = NULL WHERE id = $1', [id]);
                break;
            case 'order':
                await pool.query('UPDATE orders SET status = \'pending\', cancelled_at = NULL WHERE id = $1', [id]);
                break;
            default:
                return res.status(400).json({ error: 'Invalid type' });
        }
        
        res.json({ success: true, message: 'Item restored successfully' });
    } catch (error) {
        console.error('Restore error:', error);
        res.status(500).json({ error: 'Failed to restore item' });
    }
});

router.delete('/trash/permanent/:type/:id', isAdmin, async (req, res) => {
    try {
        const { type, id } = req.params;
        
        switch(type) {
            case 'customer':
                await pool.query('DELETE FROM users WHERE id = $1', [id]);
                break;
            case 'agent':
                await pool.query('DELETE FROM agents WHERE id = $1', [id]);
                break;
            case 'product':
                await pool.query('DELETE FROM products WHERE id = $1', [id]);
                break;
            case 'order':
                await pool.query('DELETE FROM orders WHERE id = $1', [id]);
                break;
            default:
                return res.status(400).json({ error: 'Invalid type' });
        }
        
        res.json({ success: true, message: 'Item permanently deleted' });
    } catch (error) {
        console.error('Permanent delete error:', error);
        res.status(500).json({ error: 'Failed to permanently delete item' });
    }
});

// ============================================
// EXPORTS
// ============================================
router.get('/exports/orders', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                o.order_number,
                u.full_name as customer_name,
                u.phone_number,
                p.name as product_name,
                o.quantity,
                o.total_amount,
                o.status,
                o.created_at
            FROM orders o
            LEFT JOIN users u ON o.customer_id = u.id
            LEFT JOIN products p ON o.product_id = p.id
            ORDER BY o.created_at DESC
        `);
        
        const rows = result.rows;
        if (rows.length === 0) {
            return res.status(404).json({ error: 'No orders to export' });
        }
        
        const headers = Object.keys(rows[0]);
        const csv = [
            headers.join(','),
            ...rows.map(row => headers.map(h => JSON.stringify(row[h] || '')).join(','))
        ].join('\n');
        
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename=orders_${new Date().toISOString().slice(0,10)}.csv`);
        res.send(csv);
    } catch (error) {
        console.error('Export orders error:', error);
        res.status(500).json({ error: 'Failed to export orders' });
    }
});

router.get('/exports/customers', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                full_name,
                phone_number,
                email,
                is_active,
                created_at as joined_date
            FROM users
            WHERE user_type = 'customer'
            ORDER BY created_at DESC
        `);
        
        const rows = result.rows;
        if (rows.length === 0) {
            return res.status(404).json({ error: 'No customers to export' });
        }
        
        const headers = Object.keys(rows[0]);
        const csv = [
            headers.join(','),
            ...rows.map(row => headers.map(h => JSON.stringify(row[h] || '')).join(','))
        ].join('\n');
        
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename=customers_${new Date().toISOString().slice(0,10)}.csv`);
        res.send(csv);
    } catch (error) {
        console.error('Export customers error:', error);
        res.status(500).json({ error: 'Failed to export customers' });
    }
});

router.get('/exports/products', isAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                name,
                brand_name,
                base_price as price,
                product_type,
                weight_kg,
                is_active
            FROM products
            ORDER BY brand_name
        `);
        
        const rows = result.rows;
        if (rows.length === 0) {
            return res.status(404).json({ error: 'No products to export' });
        }
        
        const headers = Object.keys(rows[0]);
        const csv = [
            headers.join(','),
            ...rows.map(row => headers.map(h => JSON.stringify(row[h] || '')).join(','))
        ].join('\n');
        
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename=products_${new Date().toISOString().slice(0,10)}.csv`);
        res.send(csv);
    } catch (error) {
        console.error('Export products error:', error);
        res.status(500).json({ error: 'Failed to export products' });
    }
});

// ============================================
// BULK ACTIONS
// ============================================



// ============================================
// WALLET / GRACE PERIOD — AGENT OVERSIGHT
// ============================================
router.post('/agent/:id/unblock', async (req, res) => {
    try {
        const { id } = req.params;
        const reason = (req.body.reason || '').trim();
        if (!reason) return res.status(400).json({ error: 'Reason is required' });

        await walletService.unblock(id, req.user.id, reason);
        res.json({ success: true });
    } catch (err) {
        console.error('unblock error:', err);
        res.status(500).json({ error: 'Failed to unblock' });
    }
});

router.post('/agent/:id/blacklist', async (req, res) => {
    try {
        const { id } = req.params;
        const reason = (req.body.reason || 'Manual blacklist').trim();

        const r = await pool.query(
            `SELECT mpesa_number, id_number, business_name, wallet_balance
             FROM agents WHERE id = $1`,
            [id]
        );
        if (r.rows.length === 0) return res.status(404).json({ error: 'Agent not found' });
        const a = r.rows[0];

        await pool.query(
            `INSERT INTO blacklist_entries
             (phone, id_number, business_name, debt_amount, reason)
             VALUES ($1, $2, $3, $4, $5)`,
            [a.mpesa_number, a.id_number, a.business_name, a.wallet_balance, reason]
        );
        await pool.query(
            `UPDATE agents SET status = 'BLACKLISTED', updated_at = NOW() WHERE id = $1`,
            [id]
        );
        res.json({ success: true });
    } catch (err) {
        console.error('blacklist error:', err);
        res.status(500).json({ error: 'Failed to blacklist' });
    }
});

// 📁 backend/src/routes/admin.routes.js
// Paste this in the "SUPPORT CALLS" section, e.g. right after
// router.get('/support-calls/active', ...) and before the /:callId routes.

// Full call log for the admin Call Center "Call history" tab.
// Reads support_calls and resolves contact names defensively, so it works
// whether the other party is stored as caller_id, callee_id, target_user_id
// or receiver_id.
router.get('/support-calls/history', isAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 300, 1000);

    const { rows } = await pool.query(
      `SELECT * FROM support_calls ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );

    const calleeOf = (r) => r.callee_id || r.target_user_id || r.receiver_id || null;

    const ids = new Set();
    rows.forEach((r) => {
      if (r.caller_id) ids.add(r.caller_id);
      const c = calleeOf(r);
      if (c) ids.add(c);
    });

    const idList = [...ids];
    const userMap = {};
    const agentMap = {};

    if (idList.length) {
      const u = await pool.query(
        `SELECT id, full_name, phone_number, user_type FROM users WHERE id = ANY($1)`,
        [idList]
      );
      u.rows.forEach((x) => { userMap[x.id] = x; });

      const a = await pool.query(
        `SELECT id, business_name FROM agents WHERE id = ANY($1)`,
        [idList]
      );
      a.rows.forEach((x) => { agentMap[x.id] = x; });
    }

    const history = rows.map((r) => {
      // Calls started by the admin are outgoing; everything else came from the app
      const outgoing =
        r.caller_type === 'admin' || (r.admin_id && r.caller_id === r.admin_id);

      const contactId = outgoing ? calleeOf(r) : r.caller_id;
      const user = contactId ? userMap[contactId] : null;
      const agent = contactId ? agentMap[contactId] : null;

      let duration = 0;
      if (r.answered_at && r.ended_at) {
        duration = Math.max(
          0,
          Math.round((new Date(r.ended_at) - new Date(r.answered_at)) / 1000)
        );
      }

      return {
        id: r.id,
        created_at: r.created_at,
        answered_at: r.answered_at || null,
        ended_at: r.ended_at || null,
        status: r.status,
        order_id: r.order_id || null,
        direction: outgoing ? 'outgoing' : 'incoming',
        contact_id: contactId,
        contact_name: agent?.business_name || user?.full_name || 'Unknown',
        contact_phone: user?.phone_number || '',
        contact_type: agent ? 'agent' : (user?.user_type || ''),
        duration_seconds: duration,
      };
    });

    res.json(history);
  } catch (err) {
    console.error('Support call history error:', err);
    res.status(500).json({ error: 'Failed to fetch call history' });
  }
});





// ============================================
// AGENTS — supporting routes for the upgraded UI
// ============================================

// 1. Bulk approve / reject / ban / unban
router.post('/agents/bulk-approve', isAdmin, async (req, res) => {
  try {
    const { agentIds = [] } = req.body;
    if (!agentIds.length) return res.status(400).json({ error: 'No agents selected' });
    const result = await pool.query(
      `UPDATE agents SET is_approved = true, approval_date = NOW(), updated_at = NOW()
       WHERE id = ANY($1) RETURNING id`,
      [agentIds]
    );
    await pool.query(
      `UPDATE users SET is_verified = true, updated_at = NOW() WHERE id = ANY($1)`,
      [agentIds]
    );
    res.json({ updated: result.rows.length });
  } catch (err) {
    console.error('Bulk approve error:', err);
    res.status(500).json({ error: 'Failed to bulk approve' });
  }
});

router.post('/agents/bulk-ban', isAdmin, async (req, res) => {
  try {
    const { agentIds = [] } = req.body;
    const result = await pool.query(
      `UPDATE agents SET is_active = false, is_online = false, updated_at = NOW()
       WHERE id = ANY($1) RETURNING id`,
      [agentIds]
    );
    await pool.query(`UPDATE users SET is_active = false, updated_at = NOW() WHERE id = ANY($1)`, [agentIds]);
    res.json({ updated: result.rows.length });
  } catch (err) {
    console.error('Bulk ban error:', err);
    res.status(500).json({ error: 'Failed to bulk ban' });
  }
});

router.post('/agents/bulk-unban', isAdmin, async (req, res) => {
  try {
    const { agentIds = [] } = req.body;
    const result = await pool.query(
      `UPDATE agents SET is_active = true, updated_at = NOW() WHERE id = ANY($1) RETURNING id`,
      [agentIds]
    );
    await pool.query(`UPDATE users SET is_active = true, updated_at = NOW() WHERE id = ANY($1)`, [agentIds]);
    res.json({ updated: result.rows.length });
  } catch (err) {
    console.error('Bulk unban error:', err);
    res.status(500).json({ error: 'Failed to bulk unban' });
  }
});

router.post('/agents/bulk-delete', isAdmin, async (req, res) => {
  try {
    const { agentIds = [] } = req.body;
    await pool.query(
      `UPDATE agents SET is_active = false, deleted_at = NOW(), updated_at = NOW() WHERE id = ANY($1)`,
      [agentIds]
    );
    await pool.query(`UPDATE users SET is_active = false, updated_at = NOW() WHERE id = ANY($1)`, [agentIds]);
    res.json({ updated: agentIds.length });
  } catch (err) {
    console.error('Bulk delete error:', err);
    res.status(500).json({ error: 'Failed to bulk delete' });
  }
});

// 2. CSV export
router.get('/exports/agents', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        a.business_name,
        u.full_name,
        u.phone_number,
        u.email,
        a.is_approved,
        a.is_active,
        a.is_online,
        COALESCE(a.commission_rate, 10) AS commission_rate,
        COALESCE(COUNT(o.id), 0) AS deliveries,
        COALESCE(SUM(o.total_amount), 0) AS revenue,
        a.created_at AS joined_date
      FROM agents a
      JOIN users u ON a.id = u.id
      LEFT JOIN orders o ON a.id = o.agent_id
      GROUP BY a.id, a.business_name, u.full_name, u.phone_number, u.email,
               a.is_approved, a.is_active, a.is_online, a.commission_rate, a.created_at
      ORDER BY a.created_at DESC
    `);

    const rows = result.rows;
    if (!rows.length) return res.status(404).json({ error: 'No agents to export' });

    const headers = Object.keys(rows[0]);
    const csv = [
      headers.join(','),
      ...rows.map(r => headers.map(h => JSON.stringify(r[h] ?? '')).join(',')),
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=agents_${new Date().toISOString().slice(0,10)}.csv`);
    res.send(csv);
  } catch (err) {
    console.error('Export agents error:', err);
    res.status(500).json({ error: 'Failed to export agents' });
  }
});



// ============================================
// INVENTORY MANAGEMENT
// ============================================

// List inventory — full joins so frontend has everything in one call
router.get('/inventory', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        ai.id,
        ai.agent_id,
        ai.product_id,
        ai.stock_quantity,
        ai.is_available,
        ai.min_stock_level,
        ai.max_stock_level,
        ai.reorder_quantity,
        ai.price_modifier,
        ai.created_at,
        ai.updated_at,
        COALESCE(p.name, 'Deleted product')       AS product_name,
        COALESCE(p.brand_name, 'Unknown')          AS brand_name,
        COALESCE(p.product_type, 'other')          AS product_type,
        COALESCE(p.base_price, 0)                  AS base_price,
        p.weight_kg,
        p.image_url,
        p.deleted_at                               AS product_deleted_at,
        COALESCE(p.is_active, false)               AS product_is_active,
        COALESCE(a.business_name, u.full_name)     AS agent_business_name,
        u.full_name                                AS agent_full_name,
        u.phone_number                             AS agent_phone
      FROM agent_inventory ai
      LEFT JOIN products p ON p.id = ai.product_id
      LEFT JOIN agents   a ON a.id = ai.agent_id
      LEFT JOIN users    u ON u.id = ai.agent_id
      ORDER BY p.brand_name NULLS LAST, p.name NULLS LAST
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Inventory error:', error);
    res.status(500).json({ error: 'Failed to fetch inventory', detail: error.message });
  }
});

// Create (upsert — same agent+product updates existing row)
router.post('/inventory', isAdmin, async (req, res) => {
  try {
    const {
      agent_id,
      product_id,
      stock_quantity   = 0,
      min_stock_level  = 5,
      max_stock_level  = 100,
      reorder_quantity = 20,
      price_modifier   = 0,
      is_available     = true,
    } = req.body;

    if (!agent_id || !product_id) {
      return res.status(400).json({ error: 'agent_id and product_id are required' });
    }

    const check = await pool.query(
      `SELECT
         (SELECT id FROM agents   WHERE id = $1) AS agent,
         (SELECT id FROM products WHERE id = $2) AS product`,
      [agent_id, product_id]
    );
    if (!check.rows[0].agent)   return res.status(404).json({ error: 'Agent not found' });
    if (!check.rows[0].product) return res.status(404).json({ error: 'Product not found' });

    const existing = await pool.query(
      `SELECT id FROM agent_inventory WHERE agent_id = $1 AND product_id = $2`,
      [agent_id, product_id]
    );

    if (existing.rows.length > 0) {
      const result = await pool.query(
        `UPDATE agent_inventory
         SET stock_quantity   = $1,
             min_stock_level  = $2,
             max_stock_level  = $3,
             reorder_quantity = $4,
             price_modifier   = $5,
             is_available     = $6,
             updated_at       = NOW()
         WHERE id = $7
         RETURNING *`,
        [stock_quantity, min_stock_level, max_stock_level,
         reorder_quantity, price_modifier, is_available, existing.rows[0].id]
      );
      return res.json(result.rows[0]);
    }

    const result = await pool.query(
      `INSERT INTO agent_inventory
         (agent_id, product_id, stock_quantity, min_stock_level,
          max_stock_level, reorder_quantity, price_modifier, is_available)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [agent_id, product_id, stock_quantity, min_stock_level,
       max_stock_level, reorder_quantity, price_modifier, is_available]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Create inventory error:', error);
    res.status(500).json({ error: 'Failed to create inventory', detail: error.message });
  }
});

// Update by id
router.put('/inventory/:id', isAdmin, async (req, res) => {
  try {
    const {
      stock_quantity,
      min_stock_level,
      max_stock_level,
      reorder_quantity,
      price_modifier,
      is_available,
    } = req.body;

    const result = await pool.query(
      `UPDATE agent_inventory
       SET stock_quantity   = COALESCE($1, stock_quantity),
           min_stock_level  = COALESCE($2, min_stock_level),
           max_stock_level  = COALESCE($3, max_stock_level),
           reorder_quantity = COALESCE($4, reorder_quantity),
           price_modifier   = COALESCE($5, price_modifier),
           is_available     = COALESCE($6, is_available),
           updated_at       = NOW()
       WHERE id = $7
       RETURNING *`,
      [stock_quantity, min_stock_level, max_stock_level,
       reorder_quantity, price_modifier, is_available, req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Inventory item not found' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Update inventory error:', error);
    res.status(500).json({ error: 'Failed to update inventory', detail: error.message });
  }
});

// Delete by id
router.delete('/inventory/:id', isAdmin, async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      'DELETE FROM agent_inventory WHERE id = $1',
      [req.params.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Inventory item not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('Delete inventory error:', error);
    res.status(500).json({ error: 'Failed to delete inventory', detail: error.message });
  }
});

// Bulk adjust — add delta to stock of many rows at once
router.post('/inventory/bulk-adjust', isAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { ids = [], delta = 0 } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No items selected' });
    }
    if (typeof delta !== 'number' || !isFinite(delta)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'delta must be a number' });
    }
    const result = await client.query(
      `UPDATE agent_inventory
       SET stock_quantity = GREATEST(0, stock_quantity + $1),
           updated_at     = NOW()
       WHERE id = ANY($2)
       RETURNING id, stock_quantity`,
      [delta, ids]
    );
    await client.query('COMMIT');
    res.json({ updated: result.rows.length, items: result.rows });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Bulk adjust error:', error);
    res.status(500).json({ error: 'Failed to bulk adjust stock', detail: error.message });
  } finally {
    client.release();
  }
});

// Bulk delete
router.post('/inventory/bulk-delete', isAdmin, async (req, res) => {
  try {
    const { ids = [] } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'No items selected' });
    }
    const result = await pool.query(
      `DELETE FROM agent_inventory WHERE id = ANY($1) RETURNING id`,
      [ids]
    );
    res.json({ deleted: result.rows.length });
  } catch (error) {
    console.error('Bulk delete error:', error);
    res.status(500).json({ error: 'Failed to bulk delete', detail: error.message });
  }
});

// CSV export
router.get('/exports/inventory', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        p.brand_name,
        p.name           AS product_name,
        p.product_type,
        p.base_price,
        a.business_name  AS agent,
        u.phone_number   AS agent_phone,
        ai.stock_quantity,
        ai.min_stock_level,
        ai.max_stock_level,
        ai.updated_at
      FROM agent_inventory ai
      JOIN products p ON ai.product_id = p.id
      LEFT JOIN agents a ON ai.agent_id = a.id
      LEFT JOIN users  u ON a.id = u.id
      ORDER BY p.brand_name, p.name
    `);

    const rows = result.rows;
    if (!rows.length) return res.status(404).json({ error: 'No inventory to export' });

    const headers = Object.keys(rows[0]);
    const csv = [
      headers.join(','),
      ...rows.map(r => headers.map(h => {
        const v = r[h];
        if (v == null) return '';
        const s = String(v);
        // Escape CSV cells with commas/quotes/newlines
        if (s.includes(',') || s.includes('"') || s.includes('\n')) {
          return `"${s.replace(/"/g, '""')}"`;
        }
        return s;
      }).join(',')),
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=inventory_${new Date().toISOString().slice(0,10)}.csv`);
    res.send(csv);
  } catch (err) {
    console.error('Export inventory error:', err);
    res.status(500).json({ error: 'Failed to export inventory', detail: err.message });
  }
});






router.get('/messages/threads', isAdmin, async (req, res) => {
  // Returns a list of users with their last message
  const result = await pool.query(`
    SELECT 
      t.id AS thread_id,
      u.id AS user_id,
      u.full_name AS name,
      u.user_type AS role,
      (SELECT body FROM chat_messages WHERE thread_id = t.id ORDER BY created_at DESC LIMIT 1) AS last_message,
      t.last_message_at AS time,
      (SELECT COUNT(*) FROM chat_messages WHERE thread_id = t.id AND sender_role != 'admin' AND read_at IS NULL) AS unread
    FROM chat_threads t
    JOIN users u ON t.customer_id = u.id OR t.agent_id = u.id
    ORDER BY t.last_message_at DESC
  `);
  res.json(result.rows);
});

router.get('/messages/threads/:threadId', isAdmin, async (req, res) => {
  const result = await pool.query(`
    SELECT id, body AS text, sender_role AS sender, created_at AS time 
    FROM chat_messages 
    WHERE thread_id = $1 ORDER BY created_at ASC
  `, [req.params.threadId]);
  res.json(result.rows);
});

router.post('/messages/threads/:threadId/reply', isAdmin, async (req, res) => {
  const { message } = req.body;
  await pool.query(`
    INSERT INTO chat_messages (thread_id, sender_id, sender_role, body)
    VALUES ($1, $2, 'admin', $3)
  `, [req.params.threadId, req.user.id, message]);
  
  await pool.query(`
    UPDATE chat_threads SET last_message_at = NOW() WHERE id = $1
  `, [req.params.threadId]);

  res.json({ success: true });
});
// ============================================
// TEMPORARY DEBUG — remove after diagnosing
// ============================================
router.get('/debug/:phone', async (req, res) => {
  try {
    const { phone } = req.params;

    const { rows: users } = await pool.query(
      `SELECT id, phone_number, full_name, user_type, is_active, is_verified
       FROM users WHERE phone_number = $1`,
      [phone]
    );

    const { rows: meta } = await pool.query(
      `SELECT
         current_database()                                 AS db_name,
         current_user                                       AS db_user,
         inet_server_addr()::text                           AS db_host,
         inet_server_port()                                 AS db_port,
         (SELECT COUNT(*) FROM users)                       AS user_count,
         (SELECT COUNT(*) FROM users WHERE user_type='admin') AS admin_count`
    );

    res.json({
      query: { phone },
      users,
      server: meta[0],
    });
  } catch (err) {
    console.error('Debug route error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
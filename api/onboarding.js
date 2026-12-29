import { getPool } from "./_lib/db.js";
import { requireUser } from "./_lib/auth.js";

const send = (res, status, body) => res.status(status).json(body);

export default async function handler(req, res) {
  try {
    const user = await requireUser(req);
    const db = getPool();
    const path = String(req.query.path || "/me");
    if (req.method === "GET" && path === "/me") {
      const result = await db.query(
        `SELECT b.id::text AS id, b.id::text AS "teamId", b.name, b.industry, b.currency,
                b.phone, b.email, b.address, b.website, b.timezone
         FROM businesses b
         LEFT JOIN business_members m ON m.business_id = b.id AND m.user_id = $1
         WHERE b.owner_user_id = $1 OR m.user_id = $1
         ORDER BY b.created_at ASC`,
        [user.id]
      );
      return send(res, 200, { user, businesses: result.rows });
    }
    if (req.method === "POST" && path === "/businesses") {
      const body = req.body || {};
      const name = String(body.businessName || "").trim();
      if (name.length < 2) return send(res, 400, { error: "Enter a valid business name." });
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const created = await client.query(
          `INSERT INTO businesses (owner_user_id,name,industry,currency,phone,email,address,timezone)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING id::text AS id, id::text AS "teamId", name, industry, currency, phone, email, address, timezone`,
          [user.id, name, body.industry || "Other", body.currency || "NGN", body.phone || null, body.email || user.email || null, body.address || null, "Africa/Lagos"]
        );
        const business = created.rows[0];
        await client.query(
          "INSERT INTO business_members (business_id,user_id,role,permissions) VALUES ($1,$2,'owner',$3::jsonb)",
          [business.id, user.id, JSON.stringify({ all: true })]
        );
        await client.query(
          "INSERT INTO branches (business_id,branch_name,status) VALUES ($1,$2,'active')",
          [business.id, String(body.branchName || "Main Branch").trim()]
        );
        await client.query("COMMIT");
        return send(res, 201, { business });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
    return send(res, 404, { error: "Onboarding endpoint not found." });
  } catch (error) {
    return send(res, error.status || 500, { error: error.message || "The request could not be completed." });
  }
}

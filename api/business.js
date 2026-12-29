import { getPool } from "./_lib/db.js";
import { requireUser } from "./_lib/auth.js";

const send = (res, status, body) => res.status(status).json(body);
const TABLES = {
  products: ["name","sku","barcode","unit","cost_price","selling_price","stock_quantity","reorder_level","track_stock","description","status"],
  categories: ["name","description","status"],
  customers: ["name","phone","email","address","customer_type","opening_balance","notes"],
  suppliers: ["name","contact_person","phone","email","address","notes"],
  expenses: ["category","description","amount","payment_method","expense_date"],
  bookings: ["customer_name","customer_phone","service_name","starts_at","ends_at","amount","notes","status"],
  branches: ["branch_name","branch_code","phone","address","status"]
};
const LIST_TABLES = new Set(["products","categories","customers","suppliers","sales","invoices","expenses","bookings","branches"]);
const toRecord = row => ({ ...row, $id: String(row.id) });
const num = value => Number(value || 0);
const clean = value => value === "" || value === undefined ? null : value;

async function assertBusiness(db, businessId, userId) {
  const result = await db.query(
    `SELECT b.id, b.name, b.currency FROM businesses b
     LEFT JOIN business_members m ON m.business_id=b.id AND m.user_id=$2
     WHERE b.id=$1 AND (b.owner_user_id=$2 OR m.user_id=$2) LIMIT 1`,
    [businessId, userId]
  );
  if (!result.rowCount) {
    const error = new Error("You do not have access to this business workspace.");
    error.status = 403;
    throw error;
  }
  return result.rows[0];
}

async function dashboard(db, businessId) {
  const [today, counts, receivables, expenses, bookings, recent, lowStock] = await Promise.all([
    db.query("SELECT COALESCE(SUM(total_amount),0) AS revenue FROM sales WHERE business_id=$1 AND sold_at::date=CURRENT_DATE", [businessId]),
    db.query(`SELECT
      (SELECT COUNT(*) FROM products WHERE business_id=$1) AS "productCount",
      (SELECT COUNT(*) FROM customers WHERE business_id=$1) AS "customerCount",
      (SELECT COUNT(*) FROM sales WHERE business_id=$1) AS "salesCount",
      (SELECT COUNT(*) FROM invoices WHERE business_id=$1) AS "invoiceCount"`, [businessId]),
    db.query("SELECT COALESCE(SUM(GREATEST(total_amount-amount_paid,0)),0) AS value FROM invoices WHERE business_id=$1 AND status <> 'cancelled'", [businessId]),
    db.query("SELECT COALESCE(SUM(amount),0) AS value FROM expenses WHERE business_id=$1", [businessId]),
    db.query("SELECT COUNT(*) AS value FROM bookings WHERE business_id=$1 AND starts_at >= now() AND status <> 'cancelled'", [businessId]),
    db.query("SELECT id::text AS id,id::text AS \"$id\",sale_number,total_amount,amount_paid,balance_due,status,sold_at FROM sales WHERE business_id=$1 ORDER BY sold_at DESC LIMIT 8", [businessId]),
    db.query("SELECT id::text AS id,id::text AS \"$id\",name,sku,stock_quantity FROM products WHERE business_id=$1 AND track_stock=true AND stock_quantity <= reorder_level AND status <> 'inactive' ORDER BY stock_quantity ASC LIMIT 10", [businessId])
  ]);
  return {
    stats: {
      todayRevenue: num(today.rows[0].revenue),
      productCount: num(counts.rows[0].productCount),
      customerCount: num(counts.rows[0].customerCount),
      salesCount: num(counts.rows[0].salesCount),
      invoiceCount: num(counts.rows[0].invoiceCount),
      receivables: num(receivables.rows[0].value),
      totalExpenses: num(expenses.rows[0].value),
      upcomingBookings: num(bookings.rows[0].value)
    },
    recentSales: recent.rows,
    lowStock: lowStock.rows
  };
}

async function listRecords(db, businessId, tableId, limit) {
  if (!LIST_TABLES.has(tableId)) throw Object.assign(new Error("This record type is not supported."), { status: 400 });
  const order = tableId === "sales" ? "sold_at" : tableId === "invoices" ? "issue_date" : tableId === "expenses" ? "expense_date" : "created_at";
  const result = await db.query(
    `SELECT *, id::text AS "$id", id::text AS id FROM ${tableId} WHERE business_id=$1 ORDER BY ${order} DESC NULLS LAST LIMIT $2`,
    [businessId, Math.min(Math.max(Number(limit || 100),1),250)]
  );
  return result.rows;
}

async function createRecord(db, businessId, tableId, data) {
  const fields = TABLES[tableId];
  if (!fields) throw Object.assign(new Error("This record type cannot be created."), { status: 400 });
  const keys = fields.filter(key => Object.prototype.hasOwnProperty.call(data || {}, key));
  if (!keys.length) throw Object.assign(new Error("Enter the record details."), { status: 400 });
  const values = keys.map(key => clean(data[key]));
  const columns = ["business_id", ...keys];
  const placeholders = ["$1", ...keys.map((_,i)=>"$"+(i+2))];
  const result = await db.query(
    `INSERT INTO ${tableId} (${columns.join(",")}) VALUES (${placeholders.join(",")}) RETURNING *, id::text AS "$id"`,
    [businessId, ...values]
  );
  if (tableId === "products" && Number(data.stock_quantity || 0) !== 0) {
    await db.query(
      "INSERT INTO stock_movements (business_id,product_id,movement_type,quantity,notes) VALUES ($1,$2,'opening',$3,'Opening stock')",
      [businessId,result.rows[0].id,Number(data.stock_quantity)]
    );
  }
  return result.rows[0];
}

async function createSale(db, businessId, userId, body) {
  if (!Array.isArray(body.items) || !body.items.length) throw Object.assign(new Error("Add at least one product."), { status: 400 });
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    if (body.customerId) {
      const customer = await client.query("SELECT id FROM customers WHERE id=$1 AND business_id=$2", [body.customerId,businessId]);
      if (!customer.rowCount) throw new Error("The selected customer does not belong to this business.");
    }
    let subtotal = 0;
    const items = [];
    for (const item of body.items) {
      const quantity = num(item.quantity);
      if (!(quantity > 0)) throw new Error("Sale quantities must be greater than zero.");
      const productResult = await client.query(
        "SELECT id,name,selling_price,stock_quantity,track_stock FROM products WHERE id=$1 AND business_id=$2 FOR UPDATE",
        [item.productId,businessId]
      );
      if (!productResult.rowCount) throw new Error("A selected product could not be found.");
      const product = productResult.rows[0];
      if (product.track_stock && num(product.stock_quantity) < quantity) throw new Error("Insufficient stock for " + product.name + ".");
      const unitPrice = num(product.selling_price);
      const lineTotal = unitPrice * quantity;
      subtotal += lineTotal;
      items.push({ product, quantity, unitPrice, lineTotal });
    }
    const discount = num(body.discountAmount);
    const tax = num(body.taxAmount);
    if (discount < 0 || discount > subtotal || tax < 0) throw new Error("Check the discount and tax amounts.");
    const total = Math.max(0, subtotal - discount + tax);
    const paid = Math.min(Math.max(0,num(body.amountPaid)),total);
    const balance = total - paid;
    const status = balance <= 0 ? "paid" : paid > 0 ? "partial" : "unpaid";
    const saleNumber = "SAL-" + new Date().toISOString().slice(0,10).replaceAll("-","") + "-" + Math.random().toString(36).slice(2,7).toUpperCase();
    const sale = await client.query(
      `INSERT INTO sales (business_id,customer_id,sale_number,subtotal,discount_amount,tax_amount,total_amount,amount_paid,balance_due,payment_method,status,created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *,id::text AS "$id"`,
      [businessId,body.customerId || null,saleNumber,subtotal,discount,tax,total,paid,balance,body.paymentMethod || "cash",status,userId]
    );
    for (const item of items) {
      await client.query(
        "INSERT INTO sale_items (sale_id,product_id,product_name,quantity,unit_price,line_total) VALUES ($1,$2,$3,$4,$5,$6)",
        [sale.rows[0].id,item.product.id,item.product.name,item.quantity,item.unitPrice,item.lineTotal]
      );
      if (item.product.track_stock) {
        await client.query("UPDATE products SET stock_quantity=stock_quantity-$1,updated_at=now() WHERE id=$2", [item.quantity,item.product.id]);
        await client.query(
          "INSERT INTO stock_movements (business_id,product_id,movement_type,quantity,reference_id,created_by,notes) VALUES ($1,$2,'sale',$3,$4,$5,$6)",
          [businessId,item.product.id,-item.quantity,sale.rows[0].id,userId,"POS sale "+saleNumber]
        );
      }
    }
    await client.query("COMMIT");
    return { sale: sale.rows[0] };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function createInvoice(db,businessId,body) {
  if (!Array.isArray(body.items) || !body.items.length) throw new Error("Add at least one invoice line.");
  const client=await db.connect();
  try {
    await client.query("BEGIN");
    if (body.customerId) {
      const customer = await client.query("SELECT id FROM customers WHERE id=$1 AND business_id=$2", [body.customerId,businessId]);
      if (!customer.rowCount) throw new Error("The selected customer does not belong to this business.");
    }
    const items=body.items.map(item=>({description:String(item.description||"").trim(),quantity:num(item.quantity),unitPrice:num(item.unitPrice)}));
    if(items.some(i=>!i.description || i.quantity<=0 || i.unitPrice<0)) throw new Error("Check the invoice line details.");
    const subtotal=items.reduce((sum,i)=>sum+i.quantity*i.unitPrice,0);
    const discount=num(body.discountAmount), tax=num(body.taxAmount);
    if(discount<0 || discount>subtotal || tax<0) throw new Error("Check the invoice discount and tax.");
    const total=Math.max(0,subtotal-discount+tax);
    const invoiceNumber="INV-"+new Date().toISOString().slice(0,10).replaceAll("-","")+"-"+Math.random().toString(36).slice(2,7).toUpperCase();
    const invoice=await client.query(
      `INSERT INTO invoices (business_id,customer_id,invoice_number,description,subtotal,discount_amount,tax_amount,total_amount,amount_paid,status,issue_date,due_date,notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,'unpaid',$9,$10,$11) RETURNING *,id::text AS "$id"`,
      [businessId,body.customerId || null,invoiceNumber,items[0].description,subtotal,discount,tax,total,body.issueDate || new Date().toISOString(),body.dueDate || null,body.notes || null]
    );
    for(const item of items) await client.query(
      "INSERT INTO invoice_items (invoice_id,description,quantity,unit_price,line_total) VALUES ($1,$2,$3,$4,$5)",
      [invoice.rows[0].id,item.description,item.quantity,item.unitPrice,item.quantity*item.unitPrice]
    );
    await client.query("COMMIT");
    return { invoice: invoice.rows[0] };
  } catch(error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

export default async function handler(req,res) {
  try {
    if (req.method !== "POST") return send(res,405,{error:"Method not allowed."});
    const user=await requireUser(req);
    const body=req.body || {};
    const action=String(body.action || "");
    const businessId=String(body.teamId || "");
    const db=getPool();
    const business=await assertBusiness(db,businessId,user.id);
    let result={};
    if(action==="dashboard") result=await dashboard(db,business.id);
    else if(action==="list_records") result={records:await listRecords(db,business.id,String(body.tableId||""),body.limit)};
    else if(action==="create_record") result={record:await createRecord(db,business.id,String(body.tableId||""),body.data||{})};
    else if(action==="delete_record") {
      const table=String(body.tableId||"");
      if(!["categories","customers","suppliers","bookings"].includes(table)) throw Object.assign(new Error("Deleting this record type is not permitted."),{status:403});
      const deleted=await db.query(`DELETE FROM ${table} WHERE id=$1 AND business_id=$2 RETURNING id`,[body.rowId,business.id]);
      if(!deleted.rowCount) throw Object.assign(new Error("Record not found."),{status:404});
      result={success:true};
    }
    else if(action==="create_sale") result=await createSale(db,business.id,user.id,body);
    else if(action==="create_invoice") result=await createInvoice(db,business.id,body);
    else if(action==="adjust_stock") {
      const quantity=num(body.quantity);
      if(quantity<=0 || !["add","remove"].includes(body.direction)) throw Object.assign(new Error("Enter a valid stock adjustment."),{status:400});
      const client=await db.connect();
      try {
        await client.query("BEGIN");
        const current=await client.query("SELECT id,stock_quantity FROM products WHERE id=$1 AND business_id=$2 FOR UPDATE",[body.productId,business.id]);
        if(!current.rowCount) throw Object.assign(new Error("Product not found."),{status:404});
        const delta=body.direction==="add"?quantity:-quantity;
        const next=num(current.rows[0].stock_quantity)+delta;
        if(next<0) throw new Error("Stock cannot be reduced below zero.");
        await client.query("UPDATE products SET stock_quantity=$1,updated_at=now() WHERE id=$2",[next,body.productId]);
        await client.query("INSERT INTO stock_movements (business_id,product_id,movement_type,quantity,notes,created_by) VALUES ($1,$2,$3,$4,$5,$6)",[business.id,body.productId,"adjustment",delta,body.notes||null,user.id]);
        await client.query("COMMIT");
      } catch(error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
      result={success:true};
    }
    else if(action==="record_invoice_payment") {
      const amount=num(body.amount);
      if(amount<=0) throw Object.assign(new Error("Enter a valid payment amount."),{status:400});
      const client=await db.connect();
      try {
        await client.query("BEGIN");
        const invoice=await client.query("SELECT id,total_amount,amount_paid FROM invoices WHERE id=$1 AND business_id=$2 FOR UPDATE",[body.invoiceId,business.id]);
        if(!invoice.rowCount) throw Object.assign(new Error("Invoice not found."),{status:404});
        const outstanding=Math.max(0,num(invoice.rows[0].total_amount)-num(invoice.rows[0].amount_paid));
        if(amount>outstanding) throw new Error("Payment exceeds the outstanding invoice balance.");
        const paid=num(invoice.rows[0].amount_paid)+amount;
        const status=paid>=num(invoice.rows[0].total_amount)?"paid":"partial";
        await client.query("INSERT INTO invoice_payments (invoice_id,amount,payment_method,reference) VALUES ($1,$2,$3,$4)",[body.invoiceId,amount,body.paymentMethod||"cash",body.reference||null]);
        await client.query("UPDATE invoices SET amount_paid=$1,status=$2 WHERE id=$3",[paid,status,body.invoiceId]);
        await client.query("COMMIT");
      } catch(error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
      result={success:true};
    }
    else throw Object.assign(new Error("Unknown business action."),{status:400});
    return send(res,200,result);
  } catch(error) {
    console.error("ETHAN BUSINESS API:",error);
    return send(res,error.status||500,{error:error.message||"The business request could not be completed."});
  }
}

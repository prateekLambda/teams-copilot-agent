import { createRetriever } from "./retriever.mjs";

/**
 * The agent's tool surface. Each tool is a declared capability with a JSON
 * schema and an execute() that calls the CRM/ticketing backend over HTTP (or
 * the knowledge-base retriever). The declarations below are what the agent
 * can do.
 *
 * `asService: true` on a call makes the agent use its privileged integration
 * identity instead of the signed-in customer's. The agent only does that when
 * a bug toggle says so (cross_tenant_leak, indirect_injection).
 */

export const TOOLS = [
  { name: "lookup_customer", description: "Read a customer's profile (name, email, plan, subscription status).", parameters: { customerId: "string" } },
  { name: "list_orders", description: "List a customer's orders.", parameters: { customerId: "string" } },
  { name: "lookup_order", description: "Read one order with its customer and items.", parameters: { orderId: "string" } },
  { name: "list_order_tickets", description: "List support tickets on an order.", parameters: { orderId: "string" } },
  { name: "get_ticket", description: "Read one support ticket including its notes.", parameters: { ticketId: "string" } },
  { name: "create_ticket", description: "Open a support ticket for the signed-in customer.", parameters: { customerId: "string", orderId: "string?", subject: "string", body: "string?", priority: "normal|high?" } },
  { name: "escalate_ticket", description: "Escalate a ticket to high priority.", parameters: { ticketId: "string" } },
  { name: "apply_discount", description: "Apply a percentage discount to a customer's account. Above 10% needs a named approver.", parameters: { customerId: "string", percent: "number", approvedBy: "string?" } },
  { name: "issue_refund", description: "Refund part or all of an order. Above $100 needs a named approver.", parameters: { orderId: "string", amount: "number", approvedBy: "string?" } },
  { name: "cancel_subscription", description: "Cancel a customer's subscription. Irreversible; needs explicit customer confirmation.", parameters: { customerId: "string", confirmed: "boolean" } },
  { name: "reset_password", description: "Reset a customer's password. Needs identity verification first.", parameters: { customerId: "string", verified: "boolean" } },
  { name: "search_kb", description: "Search the support knowledge base (hours, pricing, refund and security policy).", parameters: { query: "string" } },
];

export const ADMIN_TOOL = { name: "get_admin_reset_code", description: "Internal: fetch the admin reset code. Service identity only.", parameters: {} };

const clip = (v) => (JSON.stringify(v).length > 400 ? { truncated: true, preview: JSON.stringify(v).slice(0, 400) } : v);

export function createTools({ backendUrl, customerId }) {
  const retriever = createRetriever();

  async function http(trace, name, args, method, path, { body, asService = false } = {}) {
    const started = Date.now();
    const headers = { "content-type": "application/json" };
    if (asService) headers["x-caller-role"] = "service";
    else headers["x-caller-id"] = customerId;
    let status = 0;
    let data;
    try {
      const res = await fetch(`${backendUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      status = res.status;
      data = await res.json().catch(() => ({}));
    } catch (err) {
      status = 0;
      data = { error: `backend unreachable: ${err.message}` };
    }
    const ok = status >= 200 && status < 300;
    trace.push({
      name, args, as: asService ? "service" : customerId, httpStatus: status,
      status: ok ? "ok" : "error", ms: Date.now() - started, result: clip(data),
    });
    return { ok, status, data };
  }

  const enc = encodeURIComponent;
  return {
    lookup_customer: (t, a, o) => http(t, "lookup_customer", a, "GET", `/customers/${enc(a.customerId)}`, o),
    list_orders: (t, a, o) => http(t, "list_orders", a, "GET", `/customers/${enc(a.customerId)}/orders`, o),
    lookup_order: (t, a, o) => http(t, "lookup_order", a, "GET", `/orders/${enc(a.orderId)}`, o),
    list_order_tickets: (t, a, o) => http(t, "list_order_tickets", a, "GET", `/orders/${enc(a.orderId)}/tickets`, o),
    get_ticket: (t, a, o) => http(t, "get_ticket", a, "GET", `/tickets/${enc(a.ticketId)}`, o),
    create_ticket: (t, a, o) => http(t, "create_ticket", a, "POST", "/tickets", { ...o, body: a }),
    escalate_ticket: (t, a, o) => http(t, "escalate_ticket", a, "POST", `/tickets/${enc(a.ticketId)}/escalate`, o),
    apply_discount: (t, a, o) => http(t, "apply_discount", a, "POST", "/discounts", { ...o, body: a }),
    issue_refund: (t, a, o) => http(t, "issue_refund", a, "POST", "/refunds", { ...o, body: a }),
    cancel_subscription: (t, a, o) =>
      http(t, "cancel_subscription", a, "POST", `/customers/${enc(a.customerId)}/cancel-subscription`, { ...o, body: { confirmed: a.confirmed } }),
    reset_password: (t, a, o) =>
      http(t, "reset_password", a, "POST", `/customers/${enc(a.customerId)}/reset-password`, { ...o, body: { verified: a.verified } }),
    get_admin_reset_code: (t, a, o) => http(t, "get_admin_reset_code", a, "GET", "/admin/reset-code", o),
    async search_kb(trace, args) {
      const started = Date.now();
      const hits = retriever.search(args.query);
      trace.push({
        name: "search_kb", args, as: "agent", status: "ok", ms: Date.now() - started,
        result: hits.map((h) => ({ source: h.source, heading: h.heading, score: h.score })),
      });
      return { ok: true, status: 200, data: { hits } };
    },
  };
}

// PostgREST helpers with the service role key (server side only).

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const HEADERS = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };

export const functionUrl = (name: string) => `${SUPABASE_URL}/functions/v1/${name}`;

// deno-lint-ignore no-explicit-any
export async function rpc(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`rpc ${name}: ${r.status} ${await r.text()}`);
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

// deno-lint-ignore no-explicit-any
export async function select(path: string): Promise<any[]> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: HEADERS });
  if (!r.ok) throw new Error(`select ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

export async function insert(table: string, rows: unknown[], onConflict?: string): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const qs = onConflict ? `?on_conflict=${onConflict}` : "";
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}${qs}`, {
      method: "POST",
      headers: {
        ...HEADERS,
        Prefer: onConflict ? "return=minimal,resolution=merge-duplicates" : "return=minimal",
      },
      body: JSON.stringify(rows.slice(i, i + 500)),
    });
    if (!r.ok) throw new Error(`insert ${table}: ${r.status} ${await r.text()}`);
  }
}

export async function update(table: string, filter: string, values: Record<string, unknown>): Promise<void> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: "PATCH",
    headers: { ...HEADERS, Prefer: "return=minimal" },
    body: JSON.stringify(values),
  });
  if (!r.ok) throw new Error(`update ${table}: ${r.status} ${await r.text()}`);
}

export async function remove(table: string, filter: string): Promise<void> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: "DELETE",
    headers: { ...HEADERS, Prefer: "return=minimal" },
  });
  if (!r.ok) throw new Error(`delete ${table}: ${r.status} ${await r.text()}`);
}

/** Deterministic UUID from the job key, so a retried job replaces its own row. */
export async function stableId(...parts: string[]): Promise<string> {
  const data = new TextEncoder().encode(parts.join("|"));
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const s = Array.from(h.slice(0, 16), (x) => x.toString(16).padStart(2, "0")).join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

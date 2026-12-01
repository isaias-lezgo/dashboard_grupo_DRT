import { NextResponse } from "next/server";
import { requireClient, unauthorized } from "@/lib/session";
import { isDbConfigured } from "@/lib/db";
import { readSyncStatus } from "@/lib/sync-store";

export const runtime = "nodejs";

// El estado del caché del panel, sin el payload: lo sondea el navegador
// mientras corre el refresco en segundo plano para saber cuándo cambiar los
// datos en pantalla sin recargar. No toca GHL, así que no necesita withClient().
export async function GET() {
  const client = await requireClient();
  if (!client) return unauthorized();

  const idle = { syncedAt: null, refreshing: false };
  if (!isDbConfigured()) return json(idle);
  try {
    return json(await readSyncStatus(client));
  } catch (err) {
    // Sin base no hay refresco que esperar: el panel deja de sondear.
    console.error("[cache] status read failed:", err);
    return json(idle);
  }
}

function json(body: unknown) {
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}

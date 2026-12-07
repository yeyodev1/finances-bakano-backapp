import axios, { AxiosInstance } from "axios";
import { env } from "../config/env";
import { AuditLog } from "../models";
import { CustomError } from "../errors/customError.error";

/** Imagen del espacio tal como la devuelve métricas (logo, foto de la página, etc.). */
export interface MetricsWorkspaceImage {
  name?: string;
  url?: string;
  categoria?: string;
  tipo?: string;
}

export interface MetricsWorkspace {
  _id: string;
  name?: string;
  isActive?: boolean;
  ownerEmail?: string;
  ownerName?: string;
  adminId?: string;
  adminName?: string;
  adminEmail?: string;
  adminPhotoUrl?: string | null;
  imageUrl?: string | null;
  logoUrl?: string | null;
  pictureUrl?: string | null;
  images?: MetricsWorkspaceImage[];
  pageName?: string | null;
  instagramAccountName?: string | null;
  tipoNegocio?: string | null;
  vertical?: string | null;
  servicio?: string | null;
  createdAt?: string | Date;
  [key: string]: unknown;
}

/** Campos de imagen/identidad que se reexponen tal cual al frontend. */
export const WORKSPACE_IMAGE_FIELDS = [
  "imageUrl",
  "logoUrl",
  "pictureUrl",
  "images",
  "pageName",
  "instagramAccountName",
  "tipoNegocio",
  "vertical",
  "adminPhotoUrl",
  "adminName",
  "adminEmail",
] as const;

function readUrl(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Mejor imagen disponible del espacio: logo propio, foto de la página o la primera del catálogo. */
export function workspaceImageOf(workspace?: MetricsWorkspace | null): string | null {
  if (!workspace) return null;

  // Primero la foto de Instagram/Facebook del negocio (pictureUrl): es la que el
  // equipo reconoce de un vistazo. `imageUrl` de métricas pone el logo antes.
  const direct =
    readUrl(workspace.pictureUrl) || readUrl(workspace.imageUrl) || readUrl(workspace.logoUrl);
  if (direct) return direct;

  const images = Array.isArray(workspace.images) ? workspace.images : [];
  for (const image of images) {
    const url = readUrl(image?.url);
    if (url) return url;
  }

  return readUrl(workspace.adminPhotoUrl);
}

/** Subconjunto de campos visuales del espacio, listo para mezclar en la respuesta HTTP. */
export function workspaceVisuals(workspace: MetricsWorkspace): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of WORKSPACE_IMAGE_FIELDS) {
    out[field] = workspace[field] ?? (field === "images" ? [] : null);
  }
  out.resolvedImageUrl = workspaceImageOf(workspace);
  return out;
}

const BASE_PATH = "/integrations/finance/workspaces";

let client: AxiosInstance | null = null;

function getClient(): AxiosInstance {
  if (!client) {
    client = axios.create({
      baseURL: env.metrics.apiUrl,
      timeout: 10000,
      headers: {
        "x-finance-key": env.metrics.apiKey,
        "Content-Type": "application/json",
      },
    });
  }
  return client;
}

function isConfigured(): boolean {
  return Boolean(env.metrics.apiUrl && env.metrics.apiKey);
}

function describeError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const data = error.response?.data as { message?: string } | undefined;
    return data?.message || error.message || "Error de red";
  }
  return error instanceof Error ? error.message : String(error);
}

async function logError(action: string, entityId: string | undefined, error: unknown) {
  try {
    await AuditLog.create({
      action,
      entity: "MetricsWorkspace",
      entityId,
      level: "error",
      meta: {
        message: describeError(error),
        status: axios.isAxiosError(error) ? error.response?.status : undefined,
        url: env.metrics.apiUrl,
      },
    });
  } catch {
    console.error(`[metrics] no se pudo registrar el AuditLog de ${action}`);
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (first) {
    await delay(600);
    return fn();
  }
}

/**
 * Métricas envuelve las respuestas: `{ message, workspaces }` en los listados y
 * `{ message, workspace }` en el detalle y en el PATCH de estado.
 */
function unwrap<T>(payload: unknown): T {
  const body = payload as {
    data?: unknown;
    workspaces?: unknown;
    workspace?: unknown;
    items?: unknown;
  };
  if (body && typeof body === "object") {
    if (body.data !== undefined) return body.data as T;
    if (body.workspaces !== undefined) return body.workspaces as T;
    if (body.workspace !== undefined) return body.workspace as T;
    if (body.items !== undefined) return body.items as T;
  }
  return payload as T;
}

/**
 * Crea el espacio del cliente en métricas. El endpoint es idempotente: si ya
 * existía uno con ese nombre lo devuelve y responde `created: false`.
 */
/** CONTRATO 2: quién dio de alta el entorno desde Finanzas y con qué pago. Metrics lo guarda en el workspace. */
export interface AltaEntorno {
  origen: "finanzas";
  creadoPor: { nombre: string; email?: string | null };
  finanzasClienteId: string;
  pago: { tipo: string; monto?: number; metodo?: string; fecha?: string; referencia?: string; motivo?: string };
}

async function createWorkspace(
  name: string,
  alta?: AltaEntorno
): Promise<{ workspace: MetricsWorkspace; created: boolean } | null> {
  if (!isConfigured()) {
    console.warn("[metrics] No configurado; no se crea el espacio");
    return null;
  }

  try {
    const res = await request(() => getClient().post(BASE_PATH, alta ? { name, alta } : { name }));
    const data = res.data as { workspace?: MetricsWorkspace; created?: boolean };
    const workspace = unwrap<MetricsWorkspace>(data) ?? data.workspace;
    if (!workspace?._id) return null;
    return { workspace, created: Boolean(data.created) };
  } catch (error) {
    console.error("[metrics] Error creando el espacio:", describeError(error));
    await logError("metrics.createWorkspace", undefined, error);
    return null;
  }
}

async function listWorkspaces(): Promise<MetricsWorkspace[]> {
  if (!isConfigured()) {
    console.warn("[metrics] Backend de métricas no configurado; se devuelve lista vacía");
    return [];
  }

  try {
    const res = await request(() => getClient().get(BASE_PATH));
    const data = unwrap<MetricsWorkspace[]>(res.data);
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.error("[metrics] Error listando workspaces:", describeError(error));
    await logError("metrics.listWorkspaces", undefined, error);
    return [];
  }
}

async function getWorkspace(id: string): Promise<MetricsWorkspace> {
  if (!isConfigured()) {
    throw new CustomError("El backend de métricas no está configurado", 503);
  }

  try {
    const res = await request(() => getClient().get(`${BASE_PATH}/${id}`));
    return unwrap<MetricsWorkspace>(res.data);
  } catch (error) {
    await logError("metrics.getWorkspace", id, error);
    throw new CustomError(
      `No se pudo obtener el espacio de trabajo ${id} desde el backend de métricas: ${describeError(error)}`,
      502
    );
  }
}

async function setWorkspaceActive(
  id: string,
  isActive: boolean,
  reason?: string
): Promise<MetricsWorkspace> {
  if (!isConfigured()) {
    throw new CustomError("El backend de métricas no está configurado", 503);
  }

  // Métricas exige motivo al desactivar. Nunca se manda vacío: un corte sin
  // motivo se rechaza allá y el moroso quedaría con acceso.
  const finalReason = (reason ?? "").trim() || (isActive ? "Reactivado desde Finanzas" : "Falta de pago");

  try {
    const res = await request(() =>
      getClient().patch(`${BASE_PATH}/${id}/active`, { isActive, reason: finalReason })
    );

    await AuditLog.create({
      action: isActive ? "metrics.workspaceActivated" : "metrics.workspaceDeactivated",
      entity: "MetricsWorkspace",
      entityId: id,
      level: "info",
      meta: { isActive, reason: finalReason },
    });

    return unwrap<MetricsWorkspace>(res.data);
  } catch (error) {
    await logError("metrics.setWorkspaceActive", id, error);
    throw new CustomError(
      `No se pudo ${isActive ? "activar" : "desactivar"} el espacio de trabajo ${id}: ${describeError(error)}`,
      502
    );
  }
}

/**
 * Manda el brief del servicio (detalles + estrategia inicial) al workspace de
 * métricas, donde lo ve el equipo y acompaña los avisos de rechazos. Nunca
 * rompe el alta/edición del cliente: si métricas no responde, queda en el
 * AuditLog y se reintenta al volver a guardar.
 */
async function setWorkspaceStrategy(
  id: string,
  datos: { detalles?: string; estrategia?: string; porNombre?: string }
): Promise<boolean> {
  if (!isConfigured()) return false;

  try {
    await request(() => getClient().patch(`${BASE_PATH}/${id}/estrategia`, datos));
    return true;
  } catch (error) {
    console.error("[metrics] Error guardando la estrategia:", describeError(error));
    await logError("metrics.setWorkspaceStrategy", id, error);
    return false;
  }
}

/** Copia el servicio al workspace de métricas. Igual que la estrategia: nunca rompe el guardado. */
async function setWorkspaceService(id: string, servicio: string): Promise<boolean> {
  if (!isConfigured()) return false;

  try {
    await request(() => getClient().patch(`${BASE_PATH}/${id}/servicio`, { servicio }));
    return true;
  } catch (error) {
    console.error("[metrics] Error guardando el servicio:", describeError(error));
    await logError("metrics.setWorkspaceService", id, error);
    return false;
  }
}

async function health(): Promise<{ configured: boolean; reachable: boolean; message: string }> {
  if (!isConfigured()) {
    return {
      configured: false,
      reachable: false,
      message: "Falta configurar METRICS_API_URL o FINANCE_API_KEY",
    };
  }

  try {
    await getClient().get(BASE_PATH, { timeout: 5000 });
    return { configured: true, reachable: true, message: "Conexión con métricas correcta" };
  } catch (error) {
    return { configured: true, reachable: false, message: describeError(error) };
  }
}

/**
 * Primer pago o primer acuerdo de pago del cliente: métricas arranca a los de
 * página web y automatizaciones (crea la tarea de arranque una sola vez; a los
 * demás no les hace nada). Nunca tumba el pago ni el plazo.
 */
async function avisarArranque(id: string, motivo: "pago" | "plazo", detalle: string): Promise<void> {
  if (!isConfigured()) return;
  try {
    await getClient().post(`${BASE_PATH}/${id}/arranque`, { motivo, detalle });
  } catch (error) {
    await logError("metrics.workspace.arranque", id, error);
  }
}

export const metricsService = {
  avisarArranque,
  createWorkspace,
  isConfigured,
  listWorkspaces,
  getWorkspace,
  setWorkspaceActive,
  setWorkspaceStrategy,
  setWorkspaceService,
  health,
  workspaceImageOf,
  workspaceVisuals,
};

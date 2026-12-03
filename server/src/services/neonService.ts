import { env } from '../env.ts';
import { extractDbHostAndName, sanitizeDbErrorMessage } from '../db/tenantManager.ts';

const NEON_API_BASE = 'https://console.neon.tech/api/v2';

export interface NeonProvisionParams {
  tenantId: string;
  shopName: string;
  existingDatabaseName?: string | null;
  existingRoleName?: string | null;
  existingProjectId?: string | null;
  existingBranchId?: string | null;
}

export interface NeonProvisionResult {
  databaseName: string;
  databaseHost: string;
  connectionUrl: string;
  projectId: string;
  branchId: string;
  roleName: string;
}

export function isNeonProvisioningConfigured(): boolean {
  return Boolean(env.neonApiKey && env.neonApiKey.trim());
}

/**
 * Generates a valid, deterministic PostgreSQL identifier for a customer's database/role
 * so repeated attempts target the exact same database idempotently.
 */
export function buildTenantDatabaseIdentifier(shopName: string, tenantId: string, prefix = 'shop'): string {
  const cleanShop = String(shopName || 'store')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  const cleanTid = String(tenantId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20);
  const candidate = `${prefix}_${cleanShop || 'tenant'}_${cleanTid}`.replace(/_+/g, '_').slice(0, 58);
  return /^[a-z]/.test(candidate) ? candidate : `db_${candidate}`.slice(0, 58);
}

async function neonRequest<T = any>(
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<{ status: number; data: T }> {
  if (!isNeonProvisioningConfigured()) {
    throw new Error('NEON_API_KEY is not configured. Set NEON_API_KEY in environment variables to provision Neon databases.');
  }

  const res = await fetch(`${NEON_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.neonApiKey.trim()}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    const msg = data?.message || data?.error || `Neon API ${method} ${path} failed with HTTP ${res.status}`;
    const err: any = new Error(sanitizeDbErrorMessage(msg));
    err.status = res.status;
    err.code = data?.code;
    throw err;
  }

  return { status: res.status, data };
}

function isAlreadyExistsError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  return err?.status === 409 || msg.includes('already exists') || msg.includes('duplicate');
}

function withSslPoolParams(uri: string): string {
  if (!uri) return uri;
  if (uri.includes('sslmode=')) return uri;
  return uri.includes('?') ? `${uri}&sslmode=require` : `${uri}?sslmode=require`;
}

async function resolveProjectDefaultBranch(projectId: string): Promise<string> {
  if (env.neonBranchId) return env.neonBranchId;
  const { data } = await neonRequest<{ branches: Array<{ id: string; default?: boolean; primary?: boolean }> }>(
    'GET',
    `/projects/${encodeURIComponent(projectId)}/branches`
  );
  const branches = data?.branches || [];
  const primary = branches.find((b) => b.default || b.primary) || branches[0];
  if (!primary?.id) {
    throw new Error(`No Neon branch found in project ${projectId}.`);
  }
  return primary.id;
}

async function fetchConnectionUriFromNeon(
  projectId: string,
  branchId: string,
  databaseName: string,
  roleName: string
): Promise<string | null> {
  try {
    const qs = new URLSearchParams({
      branch_id: branchId,
      database_name: databaseName,
      role_name: roleName,
      pooled: 'true',
    });
    const { data } = await neonRequest<{ uri?: string }>(
      'GET',
      `/projects/${encodeURIComponent(projectId)}/connection_uri?${qs.toString()}`
    );
    return data?.uri ? withSslPoolParams(data.uri) : null;
  } catch {
    return null;
  }
}

async function resolveEndpointHost(projectId: string, branchId: string): Promise<string> {
  const { data } = await neonRequest<{ endpoints: Array<{ host: string; branch_id: string; pooler_enabled?: boolean }> }>(
    'GET',
    `/projects/${encodeURIComponent(projectId)}/endpoints`
  );
  const endpoints = data?.endpoints || [];
  const ep = endpoints.find((e) => e.branch_id === branchId) || endpoints[0];
  if (!ep?.host) {
    throw new Error(`No active Neon compute endpoint found for project ${projectId}.`);
  }
  // Prefer Neon's pooled endpoint hostname if standard endpoint host is returned
  if (!ep.host.includes('-pooler.') && ep.host.includes('.')) {
    const firstDot = ep.host.indexOf('.');
    return `${ep.host.slice(0, firstDot)}-pooler${ep.host.slice(firstDot)}`;
  }
  return ep.host;
}

/**
 * Provisions an isolated Neon PostgreSQL database for a registered shop.
 * Supports two modes:
 * 1) `database` mode (NEON_PROJECT_ID set): creates an isolated PostgreSQL role + database on the project's primary branch.
 * 2) `project` mode (NEON_PROVISION_MODE=project or no NEON_PROJECT_ID): creates a dedicated Neon project per customer.
 */
export async function createNeonDatabaseForTenant(params: NeonProvisionParams): Promise<NeonProvisionResult> {
  const useProjectMode = env.neonProvisionMode === 'project' || !env.neonProjectId;

  if (useProjectMode) {
    return provisionDedicatedNeonProject(params);
  }
  return provisionDatabaseInProject(params);
}

async function provisionDatabaseInProject(params: NeonProvisionParams): Promise<NeonProvisionResult> {
  const projectId = params.existingProjectId || env.neonProjectId;
  if (!projectId) {
    throw new Error('NEON_PROJECT_ID is required for database-mode provisioning.');
  }

  const branchId = params.existingBranchId || (await resolveProjectDefaultBranch(projectId));
  const databaseName = params.existingDatabaseName || buildTenantDatabaseIdentifier(params.shopName, params.tenantId, 'shop');
  const roleName = params.existingRoleName || buildTenantDatabaseIdentifier(params.shopName, params.tenantId, 'role');

  let rolePassword: string | null = null;

  // 1. Ensure dedicated customer role exists (or reset password on idempotent retry if URI cannot be retrieved)
  try {
    const roleRes = await neonRequest<{ role?: { name: string; password?: string } }>(
      'POST',
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles`,
      { role: { name: roleName } }
    );
    rolePassword = roleRes.data?.role?.password || null;
  } catch (err: any) {
    if (!isAlreadyExistsError(err)) throw err;
  }

  // 2. Ensure dedicated customer database exists (idempotent on already-exists)
  try {
    await neonRequest(
      'POST',
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases`,
      {
        database: {
          name: databaseName,
          owner_name: roleName,
        },
      }
    );
  } catch (err: any) {
    if (!isAlreadyExistsError(err)) throw err;
  }

  // 3. Retrieve pooled connection URI from Neon (or construct using endpoint host + role password)
  let connectionUrl = await fetchConnectionUriFromNeon(projectId, branchId, databaseName, roleName);

  if (!connectionUrl && !rolePassword) {
    // Role existed from a prior failed attempt and /connection_uri did not return password; reset role password safely
    const resetRes = await neonRequest<{ role?: { password?: string } }>(
      'POST',
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles/${encodeURIComponent(roleName)}/reset_password`
    );
    rolePassword = resetRes.data?.role?.password || null;
  }

  if (!connectionUrl && rolePassword) {
    const host = await resolveEndpointHost(projectId, branchId);
    connectionUrl = `postgresql://${encodeURIComponent(roleName)}:${encodeURIComponent(rolePassword)}@${host}/${encodeURIComponent(databaseName)}?sslmode=require`;
  }

  if (!connectionUrl) {
    throw new Error('Neon created the database, but connection URI could not be retrieved.');
  }

  const parsed = extractDbHostAndName(connectionUrl);
  return {
    databaseName: parsed.databaseName || databaseName,
    databaseHost: parsed.host || (await resolveEndpointHost(projectId, branchId)),
    connectionUrl,
    projectId,
    branchId,
    roleName,
  };
}

async function provisionDedicatedNeonProject(params: NeonProvisionParams): Promise<NeonProvisionResult> {
  const databaseName = params.existingDatabaseName || buildTenantDatabaseIdentifier(params.shopName, params.tenantId, 'shop');
  const roleName = params.existingRoleName || 'neondb_owner';

  // Idempotent retry if project was already created in an earlier partial attempt
  if (params.existingProjectId && params.existingBranchId) {
    const existingUri = await fetchConnectionUriFromNeon(
      params.existingProjectId,
      params.existingBranchId,
      databaseName,
      roleName
    );
    if (existingUri) {
      const parsed = extractDbHostAndName(existingUri);
      return {
        databaseName: parsed.databaseName || databaseName,
        databaseHost: parsed.host || '',
        connectionUrl: existingUri,
        projectId: params.existingProjectId,
        branchId: params.existingBranchId,
        roleName,
      };
    }
  }

  const projectName = `${String(params.shopName || 'shop').slice(0, 32)} (${params.tenantId})`;
  const { data } = await neonRequest<any>('POST', '/projects', {
    project: {
      name: projectName,
      region_id: env.neonRegionId || 'aws-ap-southeast-1',
      pg_version: env.neonPgVersion || 16,
      branch: {
        name: 'main',
        database_name: databaseName,
        role_name: roleName,
      },
    },
  });

  const projectId = data?.project?.id;
  const branchId = data?.branch?.id;
  const createdDbName = data?.databases?.[0]?.name || databaseName;
  const createdRole = data?.roles?.[0];
  const createdRoleName = createdRole?.name || roleName;
  let connectionUrl: string | null = data?.connection_uris?.[0]?.connection_uri
    ? withSslPoolParams(data.connection_uris[0].connection_uri)
    : null;

  if (!connectionUrl && createdRole?.password && data?.endpoints?.[0]?.host) {
    const epHost = String(data.endpoints[0].host);
    const pooledHost = epHost.includes('-pooler.') ? epHost : epHost.replace('.', '-pooler.');
    connectionUrl = `postgresql://${encodeURIComponent(createdRoleName)}:${encodeURIComponent(createdRole.password)}@${pooledHost}/${encodeURIComponent(createdDbName)}?sslmode=require`;
  }

  if (!connectionUrl && projectId && branchId) {
    connectionUrl = await fetchConnectionUriFromNeon(projectId, branchId, createdDbName, createdRoleName);
  }

  if (!projectId || !branchId || !connectionUrl) {
    throw new Error('Neon project provisioning succeeded partially without returning connection credentials.');
  }

  const parsed = extractDbHostAndName(connectionUrl);
  return {
    databaseName: parsed.databaseName || createdDbName,
    databaseHost: parsed.host || '',
    connectionUrl,
    projectId,
    branchId,
    roleName: createdRoleName,
  };
}

/**
 * Deletes an isolated customer database (or project) on Neon via Neon API v2.
 * Ignores 404 responses so repeated cleanup calls stay idempotent.
 */
export async function deleteNeonDatabaseForTenant(params: {
  projectId?: string | null;
  branchId?: string | null;
  databaseName?: string | null;
  roleName?: string | null;
}): Promise<{ deletedFromNeon: boolean; mode: 'database' | 'project' | 'none' }> {
  if (!isNeonProvisioningConfigured()) {
    return { deletedFromNeon: false, mode: 'none' };
  }

  const projectId = params.projectId || env.neonProjectId || '';
  const databaseName = params.databaseName || '';
  if (!projectId) {
    return { deletedFromNeon: false, mode: 'none' };
  }

  const isDedicatedProject =
    Boolean(params.projectId) &&
    (!env.neonProjectId || params.projectId !== env.neonProjectId) &&
    env.neonProvisionMode === 'project';

  if (isDedicatedProject) {
    try {
      await neonRequest('DELETE', `/projects/${encodeURIComponent(projectId)}`);
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }
    return { deletedFromNeon: true, mode: 'project' };
  }

  if (!databaseName) {
    return { deletedFromNeon: false, mode: 'none' };
  }

  const branchId = params.branchId || (await resolveProjectDefaultBranch(projectId));
  try {
    await neonRequest(
      'DELETE',
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases/${encodeURIComponent(databaseName)}`
    );
  } catch (err: any) {
    if (err?.status !== 404) throw err;
  }

  // Clean up dedicated per-tenant role if one was created (never delete shared neondb_owner)
  if (params.roleName && params.roleName !== 'neondb_owner' && params.roleName.startsWith('role_')) {
    try {
      await neonRequest(
        'DELETE',
        `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles/${encodeURIComponent(params.roleName)}`
      );
    } catch (err: any) {
      if (err?.status !== 404) {
        console.warn('[NeonService] Non-fatal role cleanup warning:', sanitizeDbErrorMessage(err));
      }
    }
  }

  return { deletedFromNeon: true, mode: 'database' };
}

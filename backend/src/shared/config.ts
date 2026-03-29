/**
 * Central config — single place all services read from.
 * All values come from environment variables (see /.env.example at repo root).
 * Never import process.env directly outside this file.
 */

function required(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
}

function optional(key: string, fallback: string): string {
  return process.env[key] || fallback;
}

export const config = {
  app: {
    port:    Number(optional("PORT", "3000")),
    nodeEnv: optional("NODE_ENV", "development"),
    isDev:   optional("NODE_ENV", "development") === "development",
  },

  db: {
    host:     optional("DB_HOST", "localhost"),
    port:     Number(optional("DB_PORT", "5432")),
    name:     optional("DB_NAME", "clinic"),
    user:     optional("DB_USER", "clinic_user"),
    password: () => required("DB_PASSWORD"),  // lazy — throws only when DB is used
  },

  nocodb: {
    url:           optional("NOCODB_URL", "http://localhost:8010"),
    adminEmail:    () => required("ADMIN_USER"),
    adminPassword: () => required("ADMIN_PASSWORD"),
  },

  redis: {
    url: optional("REDIS_URL", "redis://localhost:6379"),
  },

  vietmis: {
    baseUrl:     optional("VIETMIS_BASE_URL", "https://clinic.vietmis.vn"),
    username:    () => required("VIETMIS_USER"),   // lazy — only throws when crawler runs
    password:    () => required("VIETMIS_PASS"),
    sessionFile: optional("VIETMIS_SESSION_FILE", ".vietmis-session.json"),
    headless:    optional("CRAWLER_HEADLESS", "true") !== "false",
  },

  minio: {
    endpoint:   optional("MINIO_ENDPOINT",  "http://localhost:9000"),
    accessKey:  optional("MINIO_ROOT_USER", "minioadmin"),
    secretKey:  () => optional("MINIO_ROOT_PASSWORD", "minioadmin"),
    bucket:     optional("MINIO_BUCKET",    "clinic"),
    publicBase: optional("MINIO_PUBLIC_BASE", "http://localhost:9000/clinic"),
  },

  cache: {
    dir: optional("CACHE_DIR", ".cache"),  // mount as Docker volume for persistence
  },

  zalo: {
    oaId:          () => required("ZALO_OA_ID"),
    accessToken:   () => required("ZALO_ACCESS_TOKEN"),
    secretKey:     () => required("ZALO_SECRET_KEY"),
    apiBase:       optional("ZALO_API_BASE", "https://openapi.zalo.me"),
    zbsTemplateId: () => required("ZALO_ZBS_TEMPLATE_ID"),
  },
} as const;

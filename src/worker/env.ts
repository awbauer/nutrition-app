/**
 * Worker bindings and secrets (Env: D1, R2, KV, AI, Queue, Vectorize, API keys), the User row, Hono AppEnv.
 */
export interface Env {
  DB: D1Database;
  /** OAuth grants, tokens and registered clients for the MCP server (workers-oauth-provider). */
  OAUTH_KV: KVNamespace;
  /** Helpers injected by OAuthProvider into the default handler (the /authorize page). */
  OAUTH_PROVIDER?: import('@cloudflare/workers-oauth-provider').OAuthHelpers;
  /** Set only by the MCP handler: the user an OAuth token was granted for. Never comes from a request. */
  MCP_USER?: User;
  MEDIA: R2Bucket;
  AI: Ai;
  ASSETS: Fetcher;
  /** Background AI jobs: meals to read, and meal plans to draft (optional: without it, jobs run in waitUntil). */
  JOBS?: Queue<{ intakeId: string; userId: string } | { kind: 'meal_plan'; planId: string; userId: string }>;
  /** Foods each user has eaten, embedded for search by meaning (optional: search falls back to words). */
  HISTORY?: VectorizeIndex;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  AI_GATEWAY_ID: string;
  /** Local development only: "1" bypasses Access and uses DEV_USER_EMAIL. */
  DEV_AUTH?: string;
  DEV_USER_EMAIL?: string;
  USDA_API_KEY?: string;
  /** FatSecret Platform (OAuth 1.0 consumer key and secret). Both unset: FatSecret is skipped. */
  FATSECRET_CONSUMER_KEY?: string;
  FATSECRET_CONSUMER_SECRET?: string;
  /** Development only: point the USDA client at a mock server. */
  USDA_BASE_URL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

export interface User {
  id: string;
  access_sub: string;
  email: string | null;
  timezone: string;
}

export type AppEnv = { Bindings: Env; Variables: { user: User } };

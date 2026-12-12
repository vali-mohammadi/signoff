import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const ROLES = ['viewer', 'agent', 'editor', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export interface Identity {
  id: string;
  role: Role;
}

const roleSchema = z.enum(ROLES);

const configSchema = z.object({
  /** Token mode: one entry per agent or person. */
  identities: z
    .array(z.object({ id: z.string().min(1), role: roleSchema, token: z.string().min(8) }))
    .default([]),
  /** Outgoing webhooks. Each URL gets every event, signed with its own secret. */
  webhooks: z.array(z.object({ url: z.url(), secret: z.string().min(8) })).default([]),
  /** OAuth sign-in for the review screen: verified email to role. */
  reviewers: z.record(z.string(), roleSchema).default({}),
});

export type Config = z.infer<typeof configSchema>;

export function parseConfig(raw: unknown): Config {
  const config = configSchema.parse(raw);
  const ids = new Set<string>();
  const tokens = new Set<string>();
  for (const entry of config.identities) {
    if (ids.has(entry.id)) throw new Error(`config: identity "${entry.id}" is listed twice`);
    if (tokens.has(entry.token)) throw new Error('config: two identities share one token');
    ids.add(entry.id);
    tokens.add(entry.token);
  }
  return config;
}

export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`cannot read config file ${path}. Run "signoff init" to create one.`);
  }
  return parseConfig(JSON.parse(text));
}

/** Who is calling? Decided once, from the token the server was started with. */
export function identityForToken(config: Config, token: string | undefined): Identity {
  if (!token) throw new Error('no token given. Set SIGNOFF_TOKEN.');
  const match = config.identities.find((entry) => entry.token === token);
  if (!match) throw new Error('SIGNOFF_TOKEN does not match any identity in the config file.');
  return { id: match.id, role: match.role };
}

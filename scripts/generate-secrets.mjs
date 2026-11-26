#!/usr/bin/env node
// Prints a fresh admin password for this server. Paste it into the Railway variables (or .env).
import { randomBytes } from 'node:crypto';
process.stdout.write(`ADMIN_PASSWORD=${randomBytes(18).toString('base64url')}\n`);

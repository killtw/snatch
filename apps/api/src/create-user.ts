import { text } from 'node:stream/consumers';
import pg from 'pg';
import { credentials, signup } from './auth.js';
import { migrate } from './db.js';

async function main() {
  if (process.env.SINGLE_USER_MODE !== 'false') throw new Error('Set SINGLE_USER_MODE=false to create a multi-tenant account');
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('Set DATABASE_URL before creating a Snatch account');
  const email = process.argv[2];
  if (!email || process.argv.length !== 3 || process.stdin.isTTY) {
    throw new Error('Pass one email argument and supply the password over standard input');
  }
  const password = (await text(process.stdin)).replace(/\r?\n$/, '');
  const input = credentials.safeParse({ email, password });
  if (!input.success) throw new Error('Provide a valid email and a password between 1 and 1024 characters');

  const db = new pg.Pool({ connectionString });
  try {
    await migrate(db);
    const member = await signup(db, input.data);
    if (!member) throw new Error('Email is already registered');
    console.log('Created Snatch account for ' + member.email);
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Snatch account could not be created');
  process.exitCode = 1;
});

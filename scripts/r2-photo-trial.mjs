#!/usr/bin/env node
// Throwaway stand-in for a Sveltia upload to Cloudflare R2.
// Signs a PutObject the way Sveltia does (path-style, region "auto") and,
// when a Cloudflare API token is set, creates the bucket, CORS and r2.dev URL.
// The secret access key is read from the environment and never written out.

import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const BUCKET = process.env.R2_BUCKET || 'wiki-trial-photos';
const PREFIX = 'wiki-trial/';
const KEY = `${PREFIX}r2-photo-trial.png`;
const ORIGINS = [
  'https://gastonalonso.github.io',
  'http://localhost:4321',
  'http://127.0.0.1:4321',
];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

function authorization({ method, url, headers, payloadHash, accessKeyId, secretAccessKey, region, service, amzDate }) {
  const urlObj = new URL(url);
  const dateStamp = amzDate.slice(0, 8);
  const canonicalQuery = [...urlObj.searchParams.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');
  const canonicalHeaders = Object.entries(headers)
    .map(([name, value]) => `${name.toLowerCase()}:${String(value).trim()}`)
    .sort()
    .join('\n');
  const signedHeaders = Object.keys(headers)
    .map((name) => name.toLowerCase())
    .sort()
    .join(';');
  const canonicalRequest = [
    method,
    urlObj.pathname,
    canonicalQuery,
    `${canonicalHeaders}\n`,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function selfTest() {
  const payloadHash = sha256('');
  const headers = {
    host: 'examplebucket.s3.amazonaws.com',
    range: 'bytes=0-9',
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': '20130524T000000Z',
  };
  const header = authorization({
    method: 'GET',
    url: 'https://examplebucket.s3.amazonaws.com/test.txt',
    headers,
    payloadHash,
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 's3',
    amzDate: '20130524T000000Z',
  });
  const expected = 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41';
  if (!header.endsWith(expected)) {
    console.error(`self-test failed: ${header}`);
    process.exit(1);
  }
  console.log('self-test ok: AWS GET Object example signature matches');
}

function missingCredentials() {
  console.error(`Missing R2 credentials, so nothing was uploaded.
Set these in the environment (do not commit them):
  CLOUDFLARE_ACCOUNT_ID       32-hex account id
  R2_ACCESS_KEY_ID            R2 token access key (goes in config.yml)
  R2_SECRET_ACCESS_KEY        R2 token secret (editor prompt only)
  R2_PUBLIC_URL               https://pub-….r2.dev or a custom domain
Optional:
  CLOUDFLARE_API_TOKEN        Account token, Workers R2 Storage Edit.
                              Creates ${BUCKET}, CORS and the r2.dev URL
                              when R2_PUBLIC_URL is unset.
  R2_BUCKET                   defaults to ${BUCKET}
CORS origins the bucket needs: ${ORIGINS.join(', ')}
Then paste the printed public fields into public/admin/config.yml.`);
  process.exit(2);
}

async function cf(token, accountId, path, { method = 'GET', body } = {}) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  if (!response.ok || json.success === false) {
    const already = /already exists/i.test(text);
    if (!already) {
      throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 500)}`);
    }
  }
  return json;
}

async function ensureBucket(token, accountId) {
  await cf(token, accountId, '/r2/buckets', { method: 'POST', body: { name: BUCKET } });
  await cf(token, accountId, `/r2/buckets/${BUCKET}/cors`, {
    method: 'PUT',
    body: {
      rules: [
        {
          allowed: { methods: ['GET', 'PUT', 'DELETE', 'HEAD'], origins: ORIGINS, headers: ['*'] },
          exposeHeaders: ['ETag'],
          maxAgeSeconds: 3000,
        },
      ],
    },
  });
  const managed = await cf(token, accountId, `/r2/buckets/${BUCKET}/domains/managed`, {
    method: 'PUT',
    body: { enabled: true },
  });
  const domain = managed.result?.domain;
  return domain ? `https://${domain}` : '';
}

function pngBytes() {
  // 1×1 PNG. Enough to prove a PUT; swap in a file argument for a real photo.
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
}

async function putObject({ accountId, accessKeyId, secretAccessKey, body, contentType }) {
  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const url = `${endpoint}/${BUCKET}/${KEY}`;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const payloadHash = sha256(body);
  const headers = {
    host: new URL(url).host,
    'content-type': contentType,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const signed = authorization({
    method: 'PUT',
    url,
    headers,
    payloadHash,
    accessKeyId,
    secretAccessKey,
    region: 'auto',
    service: 's3',
    amzDate,
  });
  const response = await fetch(url, { method: 'PUT', headers: { ...headers, Authorization: signed }, body });
  if (!response.ok) {
    throw new Error(`PUT ${KEY} -> ${response.status} ${(await response.text()).slice(0, 500)}`);
  }
}

async function main() {
  selfTest();
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || '';
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || '';
  const apiToken = process.env.CLOUDFLARE_API_TOKEN || '';
  let publicUrl = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');

  if (apiToken && accountId) {
    const managed = await ensureBucket(apiToken, accountId);
    if (!publicUrl) publicUrl = managed;
    console.log(`bucket ${BUCKET} ready`);
  }

  if (!accountId || !accessKeyId || !secretAccessKey || !publicUrl) missingCredentials();

  const file = process.argv[2];
  const body = file ? await readFile(file) : pngBytes();
  const contentType = file?.endsWith('.jpg') || file?.endsWith('.jpeg') ? 'image/jpeg' : 'image/png';
  await putObject({ accountId, accessKeyId, secretAccessKey, body, contentType });
  const photoUrl = `${publicUrl}/${KEY}`;
  const check = await fetch(photoUrl);
  console.log(`uploaded ${KEY} (${body.length} bytes)`);
  console.log(`public GET ${check.status} ${check.headers.get('content-length') || ''} ${photoUrl}`);
  console.log(`markdown: ![R2 trial photo](${photoUrl})`);
  console.log(`config public_url: ${publicUrl}`);
  console.log(`config access_key_id: ${accessKeyId}`);
  console.log(`config account_id: ${accountId}`);
  console.log(`config bucket: ${BUCKET}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

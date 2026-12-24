// Disposable private S3-compatible store. Silo listens on a loopback TLS
// origin with locally generated credentials; no real AWS account or secret
// is used. Callers must never print the root or temporary credentials.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { request as httpsRequest } from 'node:https'
import { once } from 'node:events'
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

export const ENDPOINT = 'https://127.0.0.1:9000'
export const REGION = 'us-east-1'
export const BUCKET = 'private-fixture'
export const KEY = 'private/traffic.parquet'
export const OTHER_KEY = 'private/other.parquet'
export const FIXTURE_SIZE = 4432079
export const FIXTURE_SHA = 'd42574a4410d09340caaf3421b1102bda840d6cbececd028652e9a21c43d1798'

function redact(text) {
  return String(text)
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/[A-Za-z0-9+/=_-]{24,}/g, '[token]')
}

function ready() {
  return new Promise((resolve) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port: 9000,
        path: '/minio/health/ready',
        method: 'GET',
        timeout: 500,
      },
      (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      }
    )
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.end()
  })
}

export async function startStore({ silo, certsDir, dataDir: parent }) {
  mkdirSync(parent, { recursive: true })
  // Only ever delete the unique directory this test created.
  const dataDir = mkdtempSync(join(parent, 'store-'))
  const root = {
    accessKeyId: 'root' + randomBytes(8).toString('hex'),
    secretAccessKey: randomBytes(24).toString('hex'),
  }
  const child = spawn(
    silo,
    ['server', '--certs-dir', certsDir, '--quiet', '--anonymous', '--address', '127.0.0.1:9000', dataDir],
    {
      env: {
        PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: '/tmp',
        MINIO_ROOT_USER: root.accessKeyId,
        MINIO_ROOT_PASSWORD: root.secretAccessKey,
        MINIO_BROWSER: 'off',
        MINIO_SITE_REGION: REGION,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    }
  )
  let stderr = ''
  let exited = false
  child.once('exit', () => {
    exited = true
  })
  child.stderr.on('data', (chunk) => {
    if (stderr.length < 4096) stderr += chunk.toString()
  })
  let started = false
  for (let i = 0; i < 150; i++) {
    if (exited) break
    if (await ready()) {
      started = true
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (!started) {
    child.kill('SIGKILL')
    rmSync(dataDir, { recursive: true, force: true })
    throw Error('Silo did not become ready: ' + redact(stderr.trim()).slice(0, 300))
  }
  return {
    root,
    child,
    async close() {
      if (!exited) {
        child.kill('SIGTERM')
        const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
        await once(child, 'exit').catch(() => {})
        clearTimeout(timer)
      }
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

async function readerSession(sts, roleSessionName, key = KEY) {
  const { Credentials } = await sts.send(
    new AssumeRoleCommand({
      RoleArn: 'arn:aws:iam::123456789012:role/Reader',
      RoleSessionName: roleSessionName,
      DurationSeconds: 900,
      Policy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: ['s3:GetObject'],
            Resource: ['arn:aws:s3:::' + BUCKET + '/' + key],
          },
        ],
      }),
    })
  )
  if (!Credentials?.AccessKeyId || !Credentials?.SecretAccessKey || !Credentials?.SessionToken) {
    throw Error('STS did not return temporary session credentials')
  }
  const session = {
    accessKeyId: Credentials.AccessKeyId,
    secretAccessKey: Credentials.SecretAccessKey,
    sessionToken: Credentials.SessionToken,
    expiration: new Date(Credentials.Expiration),
  }
  if (!(session.expiration instanceof Date) || !(session.expiration.getTime() > Date.now())) {
    throw Error('STS session expiration is not in the future')
  }
  return session
}

export function presignGet(client, expiresIn = 300) {
  return getSignedUrl(client, new GetObjectCommand({ Bucket: BUCKET, Key: KEY }), { expiresIn })
}

export async function assumeReaderSession(root, roleSessionName, key = KEY) {
  const sts = new STSClient({ endpoint: ENDPOINT, region: REGION, credentials: root })
  try {
    return await readerSession(sts, roleSessionName, key)
  } finally {
    sts.destroy()
  }
}

export async function prepareStore(root, fixturePath, origin) {
  if (typeof origin !== 'string' || new URL(origin).origin !== origin) {
    throw Error('Expected the exact page origin for CORS')
  }
  const fixture = readFileSync(fixturePath)
  if (fixture.length !== FIXTURE_SIZE) throw Error('Unexpected fixture size')
  if (createHash('sha256').update(fixture).digest('hex') !== FIXTURE_SHA) {
    throw Error('Unexpected fixture checksum')
  }
  const client = new S3Client({
    endpoint: ENDPOINT,
    region: REGION,
    credentials: root,
    forcePathStyle: true,
  })
  const sts = new STSClient({ endpoint: ENDPOINT, region: REGION, credentials: root })
  try {
    await client.send(new CreateBucketCommand({ Bucket: BUCKET }))
    await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: KEY,
        Body: fixture,
        ContentType: 'application/octet-stream',
        CacheControl: 'private,no-store',
      })
    )
    await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: OTHER_KEY,
        Body: 'another private object',
        ContentType: 'application/octet-stream',
        CacheControl: 'private,no-store',
      })
    )
    // CORS matches web/README.md: the exact page origin and minimal headers
    // per request method, with only Content-Range exposed. Silo 2026-12-16
    // honors this configuration and rejects unconfigured origins.
    await client.send(
      new PutBucketCorsCommand({
        Bucket: BUCKET,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [origin],
              AllowedMethods: ['GET'],
              AllowedHeaders: ['Range'],
              ExposeHeaders: ['Content-Range'],
              MaxAgeSeconds: 300,
            },
            {
              AllowedOrigins: [origin],
              AllowedMethods: ['GET', 'HEAD'],
              AllowedHeaders: [
                'Range',
                'Authorization',
                'x-amz-date',
                'x-amz-content-sha256',
                'x-amz-security-token',
              ],
              ExposeHeaders: ['Content-Range'],
              MaxAgeSeconds: 300,
            },
          ],
        },
      })
    )
    const plainURL = ENDPOINT + '/' + BUCKET + '/' + KEY
    const presignedGetUrl = await presignGet(client, 300)
    const expiredGetUrl = await getSignedUrl(client, new GetObjectCommand({ Bucket: BUCKET, Key: KEY }), {
      expiresIn: 30,
      signingDate: new Date(Date.now() - 180000),
    })
    const session = await readerSession(sts, 'BloodPrivateS3Check')
    const temp = new S3Client({
      endpoint: ENDPOINT,
      region: REGION,
      credentials: session,
      forcePathStyle: true,
    })
    try {
      const head = await temp.send(new HeadObjectCommand({ Bucket: BUCKET, Key: KEY }))
      if (head.ContentLength !== FIXTURE_SIZE) throw Error('STS HEAD returned unexpected object size')
      let denied
      try {
        await temp.send(new HeadObjectCommand({ Bucket: BUCKET, Key: OTHER_KEY }))
      } catch (error) {
        denied = error
      }
      if (denied?.$metadata?.httpStatusCode !== 403) {
        throw Error('STS session was not denied access to the second object')
      }
    } finally {
      temp.destroy()
    }
    return {
      client,
      sts,
      plainURL,
      presignedGetUrl,
      expiredGetUrl,
      session,
      close() {
        client.destroy()
        sts.destroy()
      },
    }
  } catch (error) {
    client.destroy()
    sts.destroy()
    throw error
  }
}

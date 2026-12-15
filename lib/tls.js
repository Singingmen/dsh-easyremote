/**
 * Minimal self-signed X.509 certificate generator for the EasyTier HTTPS
 * listener. Uses only node:crypto — no external dependency, no OpenSSL binary.
 *
 * The certificate is an RSA-2048 self-signed leaf for exactly one IPv4 SAN
 * (the EasyTier address the user chose), valid for ~800 days. Browsers will
 * show the usual "not a public CA" warning once; after accepting it the TLS
 * channel protects the token and session cookie in transit.
 */
import { createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const OID_SHA256_RSA = '1.2.840.113549.1.1.11'
const OID_COMMON_NAME = '2.5.4.3'
const OID_BASIC_CONSTRAINTS = '2.5.29.19'
const OID_KEY_USAGE = '2.5.29.15'
const OID_EXT_KEY_USAGE = '2.5.29.37'
const OID_SUBJECT_ALT_NAME = '2.5.29.17'
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1'
const OID_CLIENT_AUTH = '1.3.6.1.5.5.7.3.2'

const VALIDITY_DAYS = 800
const RENEW_BEFORE_MS = 7 * 24 * 3600 * 1000

function lengthDer(length) {
  if (length < 0x80) return Buffer.from([length])
  const bytes = []
  let value = length
  while (value > 0) { bytes.unshift(value & 0xff); value = Math.floor(value / 256) }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content)
  return Buffer.concat([Buffer.from([tag]), lengthDer(body.length), body])
}

const sequence = (...items) => tlv(0x30, items)
const setOf = (...items) => tlv(0x31, items)
const nullDer = () => Buffer.from([0x05, 0x00])
const booleanDer = (value) => Buffer.from([0x01, 0x01, value ? 0xff : 0x00])

function oidDer(oid) {
  const parts = oid.split('.').map(Number)
  const out = [parts[0] * 40 + parts[1]]
  for (const part of parts.slice(2)) {
    if (part < 128) { out.push(part); continue }
    const stack = []
    let value = part
    while (value > 0) { stack.unshift(value & 0x7f); value = Math.floor(value / 128) }
    for (let i = 0; i < stack.length; i++) out.push(i === stack.length - 1 ? stack[i] : stack[i] | 0x80)
  }
  return tlv(0x06, Buffer.from(out))
}

function integerDerFromBuffer(bytes) {
  let buf = bytes
  while (buf.length > 1 && buf[0] === 0) buf = buf.subarray(1)
  if (buf.length > 0 && (buf[0] & 0x80) !== 0) buf = Buffer.concat([Buffer.from([0]), buf])
  return tlv(0x02, buf)
}

function integerDer(value) {
  const hex = value.toString(16)
  return integerDerFromBuffer(Buffer.from(hex.length % 2 === 0 ? hex : '0' + hex, 'hex'))
}

const utf8Der = (text) => tlv(0x0c, Buffer.from(text, 'utf8'))
const octetDer = (bytes) => tlv(0x04, bytes)

function bitStringDer(bytes, unusedBits = 0) {
  return tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]))
}

function namedBitListDer(indices) {
  const last = Math.max(...indices)
  const bytes = new Array(Math.floor(last / 8) + 1).fill(0)
  for (const index of indices) bytes[Math.floor(index / 8)] |= 0x80 >> (index % 8)
  return bitStringDer(Buffer.from(bytes), 7 - (last % 8))
}

function utcTimeDer(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0')
  const text = pad(date.getUTCFullYear() % 100)
    + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate())
    + pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + 'Z'
  return tlv(0x17, Buffer.from(text, 'ascii'))
}

function nameDer(commonName) {
  return sequence(setOf(sequence(oidDer(OID_COMMON_NAME), utf8Der(commonName))))
}

function extensionDer(oid, critical, valueDer) {
  const parts = [oidDer(oid)]
  if (critical) parts.push(booleanDer(true))
  parts.push(octetDer(valueDer))
  return sequence(...parts)
}

/** Build a self-signed certificate + PKCS#8 private key for one IPv4 SAN. */
export function createSelfSignedCertificate(address) {
  const octets = address.split('.').map(Number)
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`easyremote tls: invalid IPv4 address ${JSON.stringify(address)}`)
  }
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const spkiDer = Buffer.from(publicKey.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
  const keyObject = createPrivateKey(privateKey)

  const algorithm = sequence(oidDer(OID_SHA256_RSA), nullDer())
  const subject = nameDer(`dsh-easyremote ${address}`)
  const now = Date.now()
  const notBefore = new Date(now - 24 * 3600 * 1000)
  const notAfter = new Date(now + VALIDITY_DAYS * 24 * 3600 * 1000)

  const basicConstraints = extensionDer(OID_BASIC_CONSTRAINTS, true, sequence(booleanDer(true)))
  const keyUsage = extensionDer(OID_KEY_USAGE, true, namedBitListDer([0, 2, 5])) // digitalSignature, keyEncipherment, keyCertSign
  const extKeyUsage = extensionDer(OID_EXT_KEY_USAGE, false, sequence(oidDer(OID_SERVER_AUTH), oidDer(OID_CLIENT_AUTH)))
  const san = extensionDer(OID_SUBJECT_ALT_NAME, false, sequence(tlv(0x87, Buffer.from(octets))))
  const extensions = tlv(0xa3, sequence(basicConstraints, keyUsage, extKeyUsage, san))

  const serial = randomBytes(8)
  serial[0] &= 0x7f
  if (serial[0] === 0) serial[0] = 0x01

  const tbs = sequence(
    tlv(0xa0, integerDer(2)), // v3
    integerDerFromBuffer(serial),
    algorithm,
    subject,
    sequence(utcTimeDer(notBefore), utcTimeDer(notAfter)),
    subject,
    spkiDer,
    extensions,
  )
  const signature = sign('sha256', tbs, keyObject)
  const certificateDer = sequence(tbs, algorithm, bitStringDer(signature))
  const toPem = (label, der) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`
  const cert = toPem('CERTIFICATE', certificateDer)
  return { cert, key: privateKey, notAfter: notAfter.getTime() }
}

function usable(certPem, keyPem, address) {
  try {
    if (!certPem || !keyPem) return false
    const x509 = new X509Certificate(certPem)
    if (!x509.checkIP(address)) return false
    if (new Date(x509.validTo).getTime() < Date.now() + RENEW_BEFORE_MS) return false
    return true
  } catch { return false }
}

/**
 * Reuse a persisted certificate for this address, or create/save one.
 * Files live under `<tlsRoot>/<address>/cert.pem|key.pem`.
 */
export function ensureCertificate(address, tlsRoot) {
  const dir = join(tlsRoot, String(address).replace(/[^0-9a-fA-F.]/g, '_'))
  const certPath = join(dir, 'cert.pem')
  const keyPath = join(dir, 'key.pem')
  if (existsSync(certPath) && existsSync(keyPath)) {
    const cert = readFileSync(certPath, 'utf8')
    const key = readFileSync(keyPath, 'utf8')
    if (usable(cert, key, address)) return { cert, key, certPath, keyPath }
  }
  const made = createSelfSignedCertificate(address)
  mkdirSync(dir, { recursive: true })
  writeFileSync(keyPath, made.key, { mode: 0o600 })
  writeFileSync(certPath, made.cert)
  return { cert: made.cert, key: made.key, certPath, keyPath }
}
